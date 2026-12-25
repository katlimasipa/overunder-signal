import {
  DerivApiError,
  DerivConnectionError,
  type DerivMessage,
  type DerivSocketClient,
  type DerivTick,
} from "@/lib/deriv-socket";
import {
  isContractSettled,
  lastDigit,
  signalForDigit,
  stakeForLossStreak,
  tradeResult,
  type RecoveryStrategy,
  type StrategyTrade,
} from "@/lib/over-under-strategy";

export interface BotOptions {
  symbol: string;
  currency: string;
  duration: number;
  baseStake: number;
  recoveryMultiplier: number;
  takeProfit: number | null;
  stopLoss: number | null;
  failedCyclesToWait?: number;
  recoveryStrategy?: RecoveryStrategy;
  initialPnl?: number;
  initialLossStreak?: number;
}

export interface BotCallbacks {
  onTrade: (trade: StrategyTrade) => void;
  onPnl: (profit: number, lossStreak: number) => void;
  onStop: (reason: string) => void;
  onError: (error: Error) => void;
  onConnection?: (state: "reconnecting" | "connected", detail?: string) => void;
}

type BotSocket = Pick<
  DerivSocketClient,
  "forget" | "request" | "onClose" | "onTick" | "subscribeTicks" | "watchContract" | "reconnect"
>;

type TradeSetup = { tick: DerivTick; digit: number; label: string; stake: number };
type PendingBuy = { setup: TradeSetup; startedAt: number; shortcode?: string; longcode?: string };

export class DerivBot {
  private active = false;
  private busy = false;
  private sequence = 0;
  private pnl: number;
  private lossStreak: number;
  private lastEpoch: number | null = null;
  private failedCyclePrimed = false;
  private failedCyclesConfirmed = 0;
  private removeTickListener: (() => void) | null = null;
  private removeCloseListener: (() => void) | null = null;
  private forgetTicks: (() => void) | null = null;
  private unwatchContract: (() => void) | null = null;
  private openContractId: string | null = null;
  private openTrade: StrategyTrade | null = null;
  private pendingBuy: PendingBuy | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnecting = false;
  private disconnected = false;
  private retryCount = 0;

  constructor(
    private readonly socket: BotSocket,
    private readonly options: BotOptions,
    private readonly callbacks: BotCallbacks,
  ) {
    this.pnl = options.initialPnl ?? 0;
    this.lossStreak = options.initialLossStreak ?? 0;
  }

  get isActive(): boolean {
    return this.active;
  }

  get isBusy(): boolean {
    return this.busy || this.pendingBuy !== null || this.openContractId !== null;
  }

  get hasOpenContract(): boolean {
    return this.openContractId !== null;
  }

  async start(): Promise<void> {
    if (this.active) return;
    this.active = true;
    this.removeTickListener = this.socket.onTick((tick) => this.handleTick(tick));
    this.removeCloseListener = this.socket.onClose(() => this.connectionLost());
    try {
      const forget = await this.socket.subscribeTicks(this.options.symbol);
      if (this.active) this.forgetTicks = forget;
      else forget();
    } catch (error) {
      this.connectionLost();
      if (error instanceof Error) this.callbacks.onConnection?.("reconnecting", error.message);
    }
  }

  pause(): void {
    this.active = false;
    if (!this.isBusy) this.clearReconnect();
    this.removeTickListener?.();
    this.removeTickListener = null;
    if (!this.isBusy) {
      this.removeCloseListener?.();
      this.removeCloseListener = null;
    }
    this.forgetTicks?.();
    this.forgetTicks = null;
  }

  private handleTick(tick: DerivTick): void {
    if (
      !this.active ||
      this.disconnected ||
      this.reconnecting ||
      this.isBusy ||
      tick.epoch === this.lastEpoch
    )
      return;
    this.lastEpoch = tick.epoch;
    if (this.options.stopLoss !== null && this.pnl <= -this.options.stopLoss) {
      this.pause();
      this.callbacks.onStop("Your stop loss limit has been reached.");
      return;
    }
    const digit = lastDigit(tick.quote, tick.pip_size ?? 2);
    if (digit === null) return;

    const recoveryStrategy = this.options.recoveryStrategy ?? "under8";
    const failedCyclesToWait = Math.max(0, Math.floor(this.options.failedCyclesToWait ?? 0));
    if (failedCyclesToWait > 0) {
      if (this.lossStreak > 0) {
        this.failedCyclePrimed = false;
        this.failedCyclesConfirmed = 0;
        if (recoveryStrategy === "over1") {
          if (digit !== 0 && digit !== 1) return;
        } else if (digit !== 8 && digit !== 9) {
          return;
        }
      } else {
        const isOverOneFailureDigit = digit === 0 || digit === 1;
        if (!isOverOneFailureDigit) {
          this.failedCyclePrimed = false;
          return;
        }

        if (this.failedCyclePrimed) {
          this.failedCyclesConfirmed += 1;
          this.failedCyclePrimed = false;
        } else {
          this.failedCyclePrimed = true;
          return;
        }

        if (this.failedCyclesConfirmed < failedCyclesToWait) return;

        // Count fresh failed cycles before every entry.
        this.failedCyclesConfirmed = 0;
      }
    }

    const signal = signalForDigit(digit, this.lossStreak, recoveryStrategy);
    if (!signal) return;

    const stake = stakeForLossStreak(
      this.options.baseStake,
      this.options.recoveryMultiplier,
      this.lossStreak,
    );
    if (this.options.takeProfit !== null && this.pnl >= this.options.takeProfit) {
      this.pause();
      this.callbacks.onStop("Your take profit limit has been reached.");
      return;
    }

    this.busy = true;
    void this.placeTrade(
      tick,
      digit,
      signal.contractType,
      signal.barrier,
      signal.label,
      stake,
    ).catch((error: unknown) => {
      this.busy = false;
      if (!this.active && !this.isBusy) {
        this.pause();
        this.callbacks.onPnl(this.pnl, this.lossStreak);
      } else if (error instanceof DerivConnectionError || this.pendingBuy) this.connectionLost();
      else {
        this.callbacks.onError(
          error instanceof Error ? error : new Error("The Deriv request failed."),
        );
        if (!this.active) {
          this.pause();
          this.callbacks.onPnl(this.pnl, this.lossStreak);
        }
      }
    });
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private connectionLost(): void {
    if (!this.active && !this.isBusy) return;
    this.disconnected = true;
    this.forgetTicks?.();
    this.forgetTicks = null;
    this.unwatchContract?.();
    this.unwatchContract = null;
    this.failedCyclePrimed = false;
    this.failedCyclesConfirmed = 0;
    this.callbacks.onConnection?.("reconnecting");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.reconnecting || (!this.active && !this.isBusy)) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.retryCount++, 5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.restoreConnection();
    }, delay);
  }

  private async restoreConnection(): Promise<void> {
    if (!this.active && !this.isBusy) return;
    this.reconnecting = true;
    try {
      await this.socket.reconnect();
      if (this.pendingBuy) await this.reconcileBuy();
      this.disconnected = false;
      if (this.openContractId) this.watchOpenTrade();
      if (this.active) {
        const forget = await this.socket.subscribeTicks(this.options.symbol);
        if (this.active) this.forgetTicks = forget;
        else forget();
      }
      if (this.disconnected) throw new DerivConnectionError("Deriv disconnected during recovery.");
      this.retryCount = 0;
      this.callbacks.onConnection?.("connected");
    } catch (error) {
      this.disconnected = true;
      if (this.active || this.isBusy)
        this.callbacks.onConnection?.(
          "reconnecting",
          error instanceof Error ? error.message : undefined,
        );
    } finally {
      this.reconnecting = false;
      if (this.disconnected) this.scheduleReconnect();
    }
  }

  private async placeTrade(
    tick: DerivTick,
    digit: number,
    contractType: "DIGITOVER" | "DIGITUNDER",
    barrier: "1" | "8",
    label: string,
    stake: number,
  ): Promise<void> {
    const proposalResponse = await this.socket.request({
      proposal: 1,
      amount: stake,
      basis: "stake",
      contract_type: contractType,
      currency: this.options.currency,
      duration: this.options.duration,
      duration_unit: "t",
      underlying_symbol: this.options.symbol,
      barrier,
      subscribe: 1,
    });
    const proposalId = proposalResponse.proposal?.id;
    const askPrice = Number(proposalResponse.proposal?.ask_price);
    if (
      typeof proposalId !== "string" ||
      !Number.isFinite(askPrice) ||
      askPrice <= 0 ||
      !proposalResponse.subscription?.id
    ) {
      this.socket.forget(proposalResponse.subscription?.id);
      throw new Error("Deriv did not return a valid contract price.");
    }

    if (!this.active) {
      this.socket.forget(proposalResponse.subscription.id);
      this.busy = false;
      this.callbacks.onStop("Bot paused before the contract was placed.");
      return;
    }

    const setup = { tick, digit, label, stake };
    this.pendingBuy = {
      setup,
      startedAt: Math.floor(Date.now() / 1000),
      ...(proposalResponse.proposal?.shortcode
        ? { shortcode: proposalResponse.proposal.shortcode }
        : {}),
      ...(proposalResponse.proposal?.longcode
        ? { longcode: proposalResponse.proposal.longcode }
        : {}),
    };
    let buyResponse: DerivMessage;
    try {
      buyResponse = await this.socket.request({ buy: proposalId, price: askPrice });
    } catch (error) {
      if (error instanceof DerivApiError) this.pendingBuy = null;
      throw error;
    } finally {
      this.socket.forget(proposalResponse.subscription.id);
    }
    const contractId = buyResponse.buy?.contract_id;
    if (contractId === undefined || contractId === null)
      throw new Error("Deriv did not confirm the contract purchase.");
    const numericContractId = Number(contractId);
    if (!Number.isSafeInteger(numericContractId) || numericContractId <= 0)
      throw new Error("Deriv returned an invalid contract number.");
    this.recordPurchase(numericContractId, setup);
  }

  private recordPurchase(contractId: number, setup: TradeSetup): void {
    this.pendingBuy = null;
    this.openContractId = String(contractId);
    const { tick, digit, label, stake } = setup;
    const id = `trade-${Date.now()}-${++this.sequence}`;
    const trade: StrategyTrade = {
      id,
      time: new Date(tick.epoch * 1000).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
      entryDigit: digit,
      exitDigit: "—",
      contract: label,
      stake,
      currency: this.options.currency,
      status: "Open",
      profit: null,
    };
    this.openTrade = trade;
    this.callbacks.onTrade(trade);
    this.watchOpenTrade();
  }

  private watchOpenTrade(): void {
    if (!this.openContractId || !this.openTrade) return;
    this.unwatchContract?.();
    const trade = this.openTrade;
    this.unwatchContract = this.socket.watchContract(
      Number(this.openContractId),
      (contract) => {
        if (!this.openContractId || !isContractSettled(contract)) return;
        this.unwatchContract?.();
        this.unwatchContract = null;
        this.openContractId = null;
        this.openTrade = null;
        const profit = Number(contract["profit"]);
        const resolvedProfit = Number.isFinite(profit) ? profit : 0;
        const status = tradeResult(resolvedProfit);
        this.pnl = Math.round((this.pnl + resolvedProfit) * 100) / 100;
        this.lossStreak = status === "Lost" ? this.lossStreak + 1 : 0;
        const exitTick =
          contract["exit_spot"] ?? contract["exit_tick_display_value"] ?? contract["exit_tick"];
        const exitDigit =
          exitTick === undefined || exitTick === null
            ? "—"
            : (String(exitTick).replace(/\D/g, "").at(-1) ?? "—");
        this.callbacks.onTrade({
          ...trade,
          exitDigit,
          status,
          profit: resolvedProfit,
        });
        this.busy = false;
        this.callbacks.onPnl(this.pnl, this.lossStreak);
        if (this.options.takeProfit !== null && this.pnl >= this.options.takeProfit) {
          this.pause();
          this.callbacks.onStop("Your take profit limit has been reached.");
        } else if (this.options.stopLoss !== null && this.pnl <= -this.options.stopLoss) {
          this.pause();
          this.callbacks.onStop("Your stop loss limit has been reached.");
        }
        if (!this.active) this.pause();
      },
      () => {
        this.unwatchContract?.();
        this.unwatchContract = null;
        this.connectionLost();
      },
    );
  }

  private async reconcileBuy(): Promise<void> {
    const pending = this.pendingBuy;
    if (!pending) return;
    const response = await this.socket.request({
      statement: 1,
      action_type: "buy",
      date_from: pending.startedAt - 5,
      description: 1,
      limit: 100,
    });
    if (!response.statement || !Array.isArray(response.statement.transactions))
      throw new Error("Waiting for the Deriv statement to confirm the purchase.");
    const candidates = response.statement.transactions.filter((row) => {
      const amount = Math.abs(Number(row["amount"]));
      const time = Number(row["transaction_time"] ?? row["purchase_time"]);
      return (
        Number.isFinite(amount) &&
        Math.abs(amount - pending.setup.stake) < 0.005 &&
        Number.isFinite(time) &&
        time >= pending.startedAt - 5
      );
    });
    const matches = candidates.filter((row) =>
      pending.shortcode && row["shortcode"]
        ? row["shortcode"] === pending.shortcode
        : pending.longcode && row["longcode"]
          ? row["longcode"] === pending.longcode
          : false,
    );
    if (
      matches.length > 1 ||
      (matches.length !== 1 &&
        candidates.some(
          (row) =>
            !(pending.shortcode && row["shortcode"]) && !(pending.longcode && row["longcode"]),
        ))
    )
      throw new Error(
        "Purchase confirmation is ambiguous. Check the Deriv statement before continuing.",
      );
    if (matches.length === 1) {
      const id = Number(matches[0]?.["contract_id"]);
      if (!Number.isSafeInteger(id) || id <= 0)
        throw new Error("Waiting for the Deriv contract number.");
      this.recordPurchase(id, pending.setup);
    } else {
      this.pendingBuy = null;
      this.busy = false;
      if (!this.active) {
        this.pause();
        this.callbacks.onPnl(this.pnl, this.lossStreak);
      }
    }
  }
}
