import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { WalletService } from './wallet.service';
import { RedisService } from '../redis/redis.service';
import { EvmProvider } from '../blockchain/providers/evm.provider';
import { SolanaProvider } from '../blockchain/providers/solana.provider';
import { Web3Provider } from '../blockchain/providers/web3.provider';
import { TonProvider } from '../blockchain/providers/ton.provider';
import { MoralisProvider } from '../blockchain/providers/moralis.provider';
import { MetaplexProvider } from '../blockchain/providers/metaplex.provider';
import { WALLET_BALANCE_CHANGED } from './events/wallet-balance-changed.event';

describe('WalletService', () => {
  let service: WalletService;
  let redis: Record<string, jest.Mock>;
  let evmProvider: Record<string, any>;
  let events: Record<string, jest.Mock>;

  const TEST_ADDRESS = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';

  beforeEach(async () => {
    redis = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      hset: jest.fn().mockResolvedValue(undefined),
      hgetall: jest.fn().mockResolvedValue({}),
      lrange: jest.fn().mockResolvedValue([]),
      lpush: jest.fn().mockResolvedValue(undefined),
      ltrim: jest.fn().mockResolvedValue(undefined),
    };

    evmProvider = {
      provider: {
        getBalance: jest.fn().mockResolvedValue(BigInt('1523456000000000000')),
      },
      config: {
        symbol: 'BNB',
        decimals: 18,
        explorerApiUrl: 'https://api.etherscan.io/v2/api',
        chainId: 56,
      },
      explorerApiKey: '',
      network: 'bnb',
      isEvmNetwork: jest.fn().mockReturnValue(true),
    };

    events = {
      emit: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WalletService,
        { provide: RedisService, useValue: redis },
        { provide: EvmProvider, useValue: evmProvider },
        { provide: SolanaProvider, useValue: {} },
        { provide: Web3Provider, useValue: {} },
        { provide: TonProvider, useValue: {} },
        { provide: MoralisProvider, useValue: { isAvailable: () => false } },
        { provide: MetaplexProvider, useValue: { isAvailable: () => false } },
        { provide: ConfigService, useValue: { get: (key: string, def: string) => key === 'NETWORK' ? 'bnb' : def } },
        { provide: EventEmitter2, useValue: events },
      ],
    }).compile();

    service = module.get<WalletService>(WalletService);
  });

  describe('getBalance', () => {
    it('should fetch balance from blockchain and cache it', async () => {
      const result = await service.getBalance(TEST_ADDRESS);

      expect(result.address).toBe(TEST_ADDRESS);
      expect(result.balance).toBe('1.523456');
      expect(result.symbol).toBe('BNB');
      expect(result.network).toBe('bnb');
      expect(result.cached).toBe(false);

      expect(evmProvider.provider.getBalance).toHaveBeenCalledWith(TEST_ADDRESS);
      expect(redis.set).toHaveBeenCalledWith(
        `balance:${TEST_ADDRESS}`,
        expect.any(String),
        30,
      );
    });

    it('should return cached balance when available', async () => {
      const cachedData = {
        address: TEST_ADDRESS,
        balance: '1.523456',
        symbol: 'BNB',
        network: 'bnb',
        cached: false,
      };
      redis.get.mockResolvedValue(JSON.stringify(cachedData));

      const result = await service.getBalance(TEST_ADDRESS);

      expect(result.cached).toBe(true);
      expect(result.balance).toBe('1.523456');
      expect(evmProvider.provider.getBalance).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException for invalid address', async () => {
      await expect(service.getBalance('invalid')).rejects.toThrow('Invalid EVM address');
    });
  });

  describe('watchWallet', () => {
    it('should save wallet to Redis watchlist', async () => {
      const result = await service.watchWallet({ address: TEST_ADDRESS, label: 'Vitalik' });

      expect(result).toEqual({ success: true, address: TEST_ADDRESS });
      expect(redis.hset).toHaveBeenCalledWith(
        'watchlist',
        TEST_ADDRESS,
        expect.stringContaining('"label":"Vitalik"'),
      );
    });
  });

  describe('getWatchedWallets', () => {
    it('should return watched wallets with balances', async () => {
      redis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({ address: TEST_ADDRESS, label: 'Vitalik', addedAt: 1000 }),
      });

      const result = await service.getWatchedWallets();

      expect(result).toHaveLength(1);
      expect(result[0].address).toBe(TEST_ADDRESS);
      expect(result[0].label).toBe('Vitalik');
      expect(result[0].balance).toBe('1.523456');
      expect(result[0].symbol).toBe('BNB');
    });

    it('should emit balance changed event when balance differs', async () => {
      redis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({ address: TEST_ADDRESS, label: 'Test', addedAt: 1000 }),
      });
      redis.get.mockImplementation((key: string) => {
        if (key.startsWith('last_balance:')) return Promise.resolve('1.000000');
        return Promise.resolve(null);
      });

      await service.getWatchedWallets();

      expect(events.emit).toHaveBeenCalledWith(
        WALLET_BALANCE_CHANGED,
        expect.objectContaining({
          address: TEST_ADDRESS,
          previousBalance: '1.000000',
          currentBalance: '1.523456',
          network: 'bnb',
          symbol: 'BNB',
        }),
      );
    });
  });

  describe('getAlerts', () => {
    it('should return parsed alerts from Redis', async () => {
      const alert = { address: TEST_ADDRESS, network: 'bnb', previousBalance: '1.0', currentBalance: '2.0', symbol: 'BNB', detectedAt: 1000 };
      redis.lrange.mockResolvedValue([JSON.stringify(alert)]);

      const result = await service.getAlerts();

      expect(result).toHaveLength(1);
      expect(result[0].address).toBe(TEST_ADDRESS);
      expect(result[0].currentBalance).toBe('2.0');
    });
  });
});
