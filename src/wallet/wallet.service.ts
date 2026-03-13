import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import axios from 'axios';
import { ethers } from 'ethers';
import { RedisService } from '../redis/redis.service';
import { EvmProvider } from '../blockchain/providers/evm.provider';
import { SolanaProvider } from '../blockchain/providers/solana.provider';
import { Web3Provider } from '../blockchain/providers/web3.provider';
import { TonProvider } from '../blockchain/providers/ton.provider';
import { MoralisProvider } from '../blockchain/providers/moralis.provider';
import { MetaplexProvider } from '../blockchain/providers/metaplex.provider';
import { WatchWalletDto } from './dto/watch-wallet.dto';
import {
  WalletBalance,
  TransactionList,
  Transaction,
  WatchedWalletWithBalance,
  BalanceAlert,
  TokenBalance,
  NftItem,
} from '../blockchain/types/blockchain.types';
import {
  WALLET_BALANCE_CHANGED,
  WalletBalanceChangedEvent,
} from './events/wallet-balance-changed.event';
import { formatBalance, hasBalanceChanged } from '../utils/decimal.utils';

function toChecksumAddress(address: string): string {
  try {
    return ethers.getAddress(address.toLowerCase());
  } catch {
    throw new BadRequestException(`Invalid EVM address: ${address}`);
  }
}

const CACHE_KEYS = {
  balance: (address: string) => `balance:${address}`,
  transactions: (address: string, limit: number) => `txs:${address}:${limit}`,
  tokens: (address: string) => `tokens:${address}`,
  nfts: (address: string) => `nfts:${address}`,
  lastBalance: (address: string) => `last_balance:${address}`,
  watchlist: 'watchlist',
  alerts: 'wallet:alerts',
};

const CACHE_TTL = {
  balance: 30,
  transactions: 60,
  tokens: 120,
  nfts: 300,
};

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);
  private readonly network: string;

  constructor(
    private readonly redis: RedisService,
    private readonly evm: EvmProvider,
    private readonly sol: SolanaProvider,
    private readonly web3: Web3Provider,
    private readonly ton: TonProvider,
    private readonly moralis: MoralisProvider,
    private readonly metaplex: MetaplexProvider,
    private readonly configService: ConfigService,
    private readonly events: EventEmitter2,
  ) {
    this.network = this.configService.get<string>('NETWORK', 'ethereum');
  }

  async getBalance(address: string): Promise<WalletBalance> {
    const key = CACHE_KEYS.balance(address);
    const cached = await this.redis.get(key);
    if (cached) {
      return { ...JSON.parse(cached), cached: true };
    }

    toChecksumAddress(address);

    try {
      const raw = await this.evm.provider.getBalance(address);
      const balance = formatBalance(raw, this.evm.config.decimals);

      const result: WalletBalance = {
        address,
        balance,
        symbol: this.evm.config.symbol,
        network: this.network,
        cached: false,
      };

      await this.redis.set(key, JSON.stringify(result), CACHE_TTL.balance);
      return result;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Failed to fetch balance for ${address}`, error);
      throw new BadRequestException(`Failed to fetch balance for address: ${address}`);
    }
  }

  async getTransactions(address: string, limit = 10): Promise<TransactionList> {
    const key = CACHE_KEYS.transactions(address, limit);
    const cached = await this.redis.get(key);
    if (cached) {
      return { ...JSON.parse(cached), cached: true };
    }

    const checksummed = toChecksumAddress(address);
    let transactions: Transaction[] = [];

    try {
      if (this.moralis.isAvailable()) {
        const res = await this.moralis.sdk.EvmApi.transaction.getWalletTransactions({
          address: checksummed,
          chain: this.moralis.evmChainId as any,
          limit,
        });

        transactions = (res.result as any[]).map((tx: any) => ({
          hash: tx.hash ?? '',
          from: tx.from?.lowercase ?? tx.fromAddress ?? '',
          to: tx.to?.lowercase ?? tx.toAddress ?? '',
          value: formatBalance(tx.value ?? '0', 18),
          timestamp: tx.blockTimestamp
            ? Math.floor(new Date(tx.blockTimestamp).getTime() / 1000)
            : 0,
          status: tx.receiptStatus === '1' ? 'success' as const : 'failed' as const,
        }));
      } else {
        const params: Record<string, string | number> = {
          chainid: this.evm.config.chainId,
          module: 'account',
          action: 'txlist',
          address,
          sort: 'desc',
          page: 1,
          offset: limit,
        };

        if (this.evm.explorerApiKey) {
          params.apikey = this.evm.explorerApiKey;
        }

        const { data } = await axios.get(this.evm.config.explorerApiUrl, { params });
        const txList = Array.isArray(data.result) ? data.result : [];
        transactions = txList.map((tx: any) => ({
          hash: tx.hash,
          from: tx.from,
          to: tx.to,
          value: formatBalance(tx.value || '0', 18),
          timestamp: Number(tx.timeStamp),
          status: tx.isError === '0' ? 'success' as const : 'failed' as const,
        }));
      }
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Failed to fetch transactions for ${address}`, error);
      throw new BadRequestException(`Failed to fetch transactions for address: ${address}`);
    }

    const result: TransactionList = {
      address,
      transactions,
      network: this.network,
      cached: false,
    };

    await this.redis.set(key, JSON.stringify(result), CACHE_TTL.transactions);
    return result;
  }

  async watchWallet(dto: WatchWalletDto): Promise<{ success: boolean; address: string }> {
    await this.redis.hset(
      CACHE_KEYS.watchlist,
      dto.address,
      JSON.stringify({ address: dto.address, label: dto.label, addedAt: Date.now() }),
    );
    return { success: true, address: dto.address };
  }

  async getWatchedWallets(): Promise<WatchedWalletWithBalance[]> {
    const all = await this.redis.hgetall(CACHE_KEYS.watchlist);
    const results: WatchedWalletWithBalance[] = [];

    for (const [, value] of Object.entries(all)) {
      const wallet = JSON.parse(value);

      try {
        const { balance, symbol } = await this.getBalance(wallet.address);

        const prev = await this.redis.get(CACHE_KEYS.lastBalance(wallet.address));
        if (prev && hasBalanceChanged(prev, balance)) {
          this.events.emit(WALLET_BALANCE_CHANGED, {
            address: wallet.address,
            network: this.network,
            symbol,
            previousBalance: prev,
            currentBalance: balance,
            detectedAt: Date.now(),
          } as WalletBalanceChangedEvent);
        }

        await this.redis.set(CACHE_KEYS.lastBalance(wallet.address), balance);

        results.push({
          address: wallet.address,
          label: wallet.label,
          addedAt: wallet.addedAt,
          balance,
          symbol,
        });
      } catch (error) {
        this.logger.warn(`Failed to fetch balance for watched wallet ${wallet.address}`, error);
        results.push({
          address: wallet.address,
          label: wallet.label,
          addedAt: wallet.addedAt,
          balance: 'error',
          symbol: this.evm.config?.symbol ?? '',
        });
      }
    }

    return results;
  }

  async getAlerts(): Promise<BalanceAlert[]> {
    const raw = await this.redis.lrange(CACHE_KEYS.alerts, 0, -1);
    return raw.map((item) => JSON.parse(item) as BalanceAlert);
  }

  async getTokenBalances(address: string): Promise<TokenBalance[]> {
    if (!this.moralis.isAvailable()) {
      return [];
    }

    const key = CACHE_KEYS.tokens(address);
    const cached = await this.redis.get(key);
    if (cached) {
      return JSON.parse(cached);
    }

    const checksummed = toChecksumAddress(address);

    try {
      const res = await this.moralis.sdk.EvmApi.token.getWalletTokenBalances({
        address: checksummed,
        chain: this.moralis.evmChainId as any,
      });

      const tokens: TokenBalance[] = res.result.map((item: any) => ({
        contractAddress: item.token?.contractAddress?.lowercase ?? '',
        name: item.token?.name ?? '',
        symbol: item.token?.symbol ?? '',
        decimals: item.token?.decimals ?? 18,
        balance: formatBalance(item.value ?? '0', item.token?.decimals ?? 18),
        network: this.network,
      }));

      await this.redis.set(key, JSON.stringify(tokens), CACHE_TTL.tokens);
      return tokens;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Failed to fetch tokens for ${address}`, error);
      throw new BadRequestException(`Failed to fetch token balances for address: ${address}`);
    }
  }

  async getNfts(address: string): Promise<NftItem[]> {
    if (!this.moralis.isAvailable()) {
      return [];
    }

    const key = CACHE_KEYS.nfts(address);
    const cached = await this.redis.get(key);
    if (cached) {
      return JSON.parse(cached);
    }

    const checksummed = toChecksumAddress(address);

    try {
      const res = await this.moralis.sdk.EvmApi.nft.getWalletNFTs({
        address: checksummed,
        chain: this.moralis.evmChainId as any,
      });

      const nfts: NftItem[] = (res.result as any[]).map((item: any) => ({
        contractAddress: item.tokenAddress?.lowercase ?? '',
        tokenId: item.tokenId ?? '',
        name: item.name ?? '',
        symbol: item.symbol ?? '',
        network: this.network,
      }));

      await this.redis.set(key, JSON.stringify(nfts), CACHE_TTL.nfts);
      return nfts;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Failed to fetch NFTs for ${address}`, error);
      throw new BadRequestException(`Failed to fetch NFTs for address: ${address}`);
    }
  }
}
