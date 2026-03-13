# Blockchain Wallet Monitor API — BNB Chain (BSC)

API для мониторинга кошельков в сети BNB Chain (BSC). Построено на NestJS + Redis + ethers.js.

---

## Быстрый старт

```bash
npm install
cp .env.example .env        # ключи уже настроены для BSC
docker-compose up -d        # поднять Redis + приложение
```

Или без Docker:

```bash
npm install
docker-compose up -d redis  # только Redis
npm run start:dev           # запуск локально
```

Swagger: **http://localhost:3000/api**

---

## Выбранная сеть

**BNB Chain (BSC)** — `NETWORK=bnb`

| Параметр | Значение |
|---|---|
| RPC | `https://bsc-dataseed.binance.org` |
| Chain ID | 56 |
| Символ | BNB |
| Explorer API | Etherscan V2 (BscScan) |
| Библиотека | ethers.js v6 |

---

## Реализованные эндпоинты

### Обязательные

| Метод | Маршрут | Описание | Кэш |
|---|---|---|---|
| `getBalance` | `GET /wallet/:address/balance` | Баланс кошелька в BNB | 30 сек |
| `getTransactions` | `GET /wallet/:address/transactions?limit=10` | Последние N транзакций через BscScan API | 60 сек |
| `watchWallet` | `POST /wallets/watch` | Добавить адрес в watchlist (Redis) | — |
| `getWatchedWallets` | `GET /wallets/watched` | Watchlist с актуальными балансами | — |

### Опциональные

| Метод | Маршрут | Описание | Кэш |
|---|---|---|---|
| `getAlerts` | `GET /wallets/alerts` | Алерты об изменении баланса | — |
| `getTokenBalances` | `GET /wallet/:address/tokens` | BEP-20 токены через Moralis | 120 сек |
| `getNfts` | `GET /wallet/:address/nfts` | NFT через Moralis | 300 сек |
| `WalletListener` | событие `wallet.balance.changed` | Сохраняет алерт в Redis при изменении баланса | — |

---

## Примеры запросов

**GET /wallet/:address/balance**
```json
{
  "address": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
  "balance": "1.523456",
  "symbol": "BNB",
  "network": "bnb",
  "cached": false
}
```

**GET /wallet/:address/transactions?limit=5**
```json
{
  "address": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
  "transactions": [
    {
      "hash": "0xabc123...",
      "from": "0xd8dA6B...",
      "to": "0xAbcDef...",
      "value": "0.100000",
      "timestamp": 1700000000,
      "status": "success"
    }
  ],
  "network": "bnb",
  "cached": false
}
```

**POST /wallets/watch**
```json
// request
{ "address": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "label": "Vitalik" }

// response 201
{ "success": true, "address": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" }
```

**GET /wallets/watched**
```json
[
  {
    "address": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
    "label": "Vitalik",
    "addedAt": 1700000000000,
    "balance": "1.523456",
    "symbol": "BNB"
  }
]
```

**GET /wallets/alerts**
```json
[
  {
    "address": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
    "network": "bnb",
    "symbol": "BNB",
    "previousBalance": "1.000000",
    "currentBalance": "1.523456",
    "detectedAt": 1700001000000
  }
]
```

---

## Архитектура

```
src/
├── blockchain/
│   ├── providers/
│   │   ├── evm.provider.ts        ← ethers.js (BSC RPC)
│   │   ├── moralis.provider.ts    ← Moralis (токены, NFT)
│   │   └── ...                    ← остальные провайдеры
│   └── types/blockchain.types.ts  ← WalletBalance, Transaction, TokenBalance, NftItem
├── redis/
│   └── redis.service.ts           ← клиент Redis: get/set/hset/hgetall/lpush/lrange/ltrim
├── utils/
│   └── decimal.utils.ts           ← formatBalance(raw, decimals), hasBalanceChanged()
└── wallet/
    ├── wallet.controller.ts       ← маршруты
    ├── wallet.service.ts          ← бизнес-логика
    ├── wallet.listener.ts         ← обработчик события balance changed
    ├── wallet.service.spec.ts     ← unit-тесты
    ├── events/
    │   └── wallet-balance-changed.event.ts
    └── dto/
        ├── watch-wallet.dto.ts
        └── get-transactions.dto.ts
```

---

## Технические детали

- **Баланс**: получается через `ethers.JsonRpcProvider.getBalance()`, конвертируется из wei в BNB через `decimal.js` (без потери точности)
- **Транзакции**: Moralis SDK (если ключ задан) или BscScan Explorer API (fallback)
- **Кэширование**: Redis с TTL — баланс 30 сек, транзакции 60 сек, токены 120 сек, NFT 300 сек
- **Алерты**: при обновлении watchlist сравнивается текущий и предыдущий баланс; при расхождении эмитится событие `wallet.balance.changed`, которое `WalletListener` сохраняет в Redis (lpush + ltrim, макс. 50 записей)
- **Валидация**: checksum-адреса через `ethers.getAddress()`, невалидные адреса — `400 Bad Request`

---

## Тесты

```bash
npm test
```

Unit-тесты покрывают:
- `getBalance` — получение с блокчейна + кэширование + невалидный адрес
- `watchWallet` — сохранение в watchlist
- `getWatchedWallets` — получение с балансами + эмиссия события при изменении
- `getAlerts` — чтение алертов из Redis

---

## Переменные окружения

| Переменная | Описание | Значение по умолчанию |
|---|---|---|
| `NETWORK` | Сеть блокчейна | `bnb` |
| `BNB_RPC_URL` | RPC-эндпоинт BSC | `https://bsc-dataseed.binance.org` |
| `BSCSCAN_API_KEY` | Ключ BscScan API | — |
| `MORALIS_API_KEY` | Ключ Moralis (токены, NFT) | — |
| `REDIS_HOST` | Хост Redis | `redis` |
| `REDIS_PORT` | Порт Redis | `6379` |
| `PORT` | Порт приложения | `3000` |

---

## Тестовый адрес

```
0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045
```
