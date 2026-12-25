# wallet-cli

A command-line wallet for a MetaMask Secret Recovery Phrase (12 words) that runs only on your computer. It lists the phrase's accounts, shows their balances and sends coins and tokens on eight networks. There is no server and no API. The phrase stays in a `.env` file on your machine, and every transaction is signed locally.

| Network | Assets | Library |
|---|---|---|
| Bitcoin (native SegWit, `bc1q…`) | BTC | @scure/btc-signer, @scure/bip32 |
| Ethereum | ETH, USDT, USDC | viem |
| TRON | TRX, USDT | TronWeb |
| Polygon | POL, USDT, USDC | viem |
| Solana | SOL, USDT, USDC | @solana/kit, @metamask/key-tree |
| BNB Smart Chain | BNB, USDT, USDC | viem |
| Base | ETH, USDT, USDC | viem |
| Arbitrum One | ETH, USDT, USDC | viem |

It works out of the box with 52 tested free public endpoints from 25 independent operators. You can add Alchemy or any other provider later (see [Your own RPC endpoints](#your-own-rpc-endpoints-alchemy-and-others)).

## Requirements

- **Node.js 22.22.2 or newer on the 22.x line, or 24.15 or newer.** 22.24.0 is recommended; it's in `.nvmrc`, so with nvm you can run `nvm use`. The tool refuses to start on Node older than 22.12.
  On Node 22.22.x, `npm install` prints an `EBADENGINE` warning because TronWeb asks for Node 22.23.4 or newer. The tool and all its tests work on 22.22.2; upgrading Node removes the warning.
- Internet access over HTTPS. No account or API key is needed.

## Setup

```sh
cd wallet-cli
npm install
```

Create `.env` from the template. In PowerShell:

```powershell
Copy-Item .env.example .env
```

In Git Bash, macOS or Linux:

```sh
cp .env.example .env
```

Open `.env` and replace the placeholder with your 12 words. Keep the quotes:

```ini
MNEMONIC="word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12"
```

Capital letters and extra spaces don't matter. If a word is misspelled, the error names its position ("Word #3 … isn't in the BIP-39 English word list") and never repeats the words.

Then check everything:

```sh
npm run check
```

## Commands

| Command | What it does |
|---|---|
| `npm run check` | Checks the phrase, the key derivation, every network connection and the price sources |
| `npm run accounts` | Lists the accounts of each network with their ID, address and derivation path |
| `npm run balance` | Shows every asset with a balance above zero, with its exact amount and USD value |
| `npm run transfer` | Sends a coin or token: an exact amount or `max` |
| `npm start` | Interactive menu with all of the above |

npm passes options to the tool after `--`:

```sh
npm run balance -- --network eth,sol --count 10
```

- `--network` (`-n`) takes `btc`, `eth`, `trx`, `pol`, `sol`, `bnb`, `base` or `arb`, a comma-separated list, or `all` (the default). Full names work too, such as `bitcoin`, `ethereum`, `tron`, `polygon`, `solana`, `bsc`, `binance` and `arbitrum`.
- `--count` (`-c`) sets how many accounts to load per network. The default is `ACCOUNT_COUNT` in `.env`.
- `npx tsx src/cli.ts --help` lists every command and option.

### Check

```text
Wallet
  ✔ Recovery phrase  12 words, valid BIP-39 checksum (from .env)
  ✔ Key derivation   matches the published test vectors (BIP-44, BIP-84 SegWit, SLIP-10 ed25519)

Networks
  ✔ Bitcoin          Connected via bitcoin-rpc.publicnode.com (475 ms) · 5/6 endpoints healthy · block 980,429
      Account 1: bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu
      Transactions are test-validated by a Bitcoin Core node before broadcast
  ✔ Ethereum         Connected via eth.drpc.org (289 ms) · 8/8 endpoints healthy · block 26,643,762
      Account 1: 0x9858EfFD232B4033E47d90003D41EC34EcaEda94
  ✔ TRON             Connected via tron-rpc.publicnode.com (290 ms) · 3/3 endpoints healthy · block 88,919,954
  …
  ✔ Arbitrum One     Connected via arb1.arbitrum.io (259 ms) · 7/7 endpoints healthy · block 533,878,386

Prices
  ✔ 5/5 sources answered (CoinGecko, Coinbase, Kraken, Binance, OKX)

Summary
  ✔ 8/8 networks connected, all healthy
```

These samples were made with the public BIP-39 test phrase (`abandon … about`), so the addresses in them are well-known test addresses, not yours.

- `✔`: connected and healthy.
- `⚠`: connected, but something needs your attention. For example, only one endpoint is healthy, so there's no failover; all healthy endpoints belong to one operator; one of your own endpoints is down; or an endpoint was excluded for serving another chain.
- `✖`: no working connection to that network right now. The other networks still work.

`npm run check -- --verbose` lists every endpoint with its block height, how far behind it is, its latency and why it was set aside. `check` exits with code 1 when a network is unreachable or the phrase is missing or invalid, so you can use it in scripts.

### Accounts

```text
Bitcoin
  Native SegWit (BIP-84). The address shown is MetaMask's receive address /0/0; balances include every address of the account.
  ID  Account    Address                                     Derivation path
   1  Account 1  bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu  m/84'/0'/0'/0/0
   2  Account 2  bc1qku0qh0mc00y8tk0n65x2tqw4trlspak0fnjmfz  m/84'/0'/1'/0/0

Ethereum · Polygon · BNB Smart Chain · Base · Arbitrum One
  Same addresses on every EVM network
  ID  Account    Address                                     Derivation path
   1  Account 1  0x9858EfFD232B4033E47d90003D41EC34EcaEda94  m/44'/60'/0'/0/0
   2  Account 2  0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0  m/44'/60'/0'/0/1
```

The ID is the number you give to `transfer --from`. Account N here is the same account as "Account N" in MetaMask for the same phrase.

### Balance

```text
TRON  $70,962.35
  ID  Account                    Asset                            Amount       Value
   1  Account 1 TUEZSdKs…hGWYdH  USDT Tether USD (TRC-20)  71,046.182221  $70,962.35
```

- Every asset with a balance above zero is listed, however small. Zero balances are left out, and a closing line names the networks where the loaded accounts hold nothing.
- Amounts are exact: the on-chain integer divided by 10^decimals, never rounded. For example, USDT on TRON has 6 decimals, so the raw balance 71046182221 is shown as 71,046.182221.
- USD values use the median of up to five price sources, so one wrong quote can't skew them. If no source answers, the amounts are still shown, without values.
- Bitcoin adds up every address of each account, receive and change, the way MetaMask does. Unconfirmed amounts are shown separately.

### Transfer

Give every option on the command line:

```sh
npm run transfer -- --network eth --asset USDT --from 1 --to 0xRecipient… --amount max
npm run transfer -- -n sol -a SOL -f 2 -t <address> -m 0.25
npm run transfer -- -n btc -a BTC -f 1 -t bc1q… -m max --dry-run
```

You can also leave options out: `npm run transfer` asks for anything missing, and shows each account's balance when it asks which one to send from.

| Option | Meaning |
|---|---|
| `-n, --network` | `btc`, `eth`, `trx`, `pol`, `sol`, `bnb`, `base` or `arb` |
| `-a, --asset` | `BTC`, `ETH`, `TRX`, `POL`, `SOL`, `BNB`, `USDT` or `USDC` |
| `-f, --from` | Account ID, from `npm run accounts` |
| `-t, --to` | Recipient address |
| `-m, --amount` | A number such as `12.5`, or `max` |
| `--dry-run` | Check everything and show the review, but sign and send nothing |
| `-y, --yes` | Send without the confirmation question (use with care) |

Before anything is signed, the tool shows a review: network, from, to, amount, network fee, what stays in the account, and the balances before and after. It then asks `Send … ?`, and the answer defaults to **No**. After sending, it follows the transaction until it confirms and prints the explorer link and the fee actually paid.

#### What "max" sends

| Asset | "max" sends | What stays in the account |
|---|---|---|
| USDT, USDC (every network) | The whole token balance | No token left. The fee is paid in the network's coin, which must cover it |
| ETH, BNB, POL, TRX, SOL, BTC | Balance − network fee − $0.50 worth of the coin | $0.50 worth of the coin |

The reserve is `MAX_NATIVE_RESERVE_USD` in `.env` (default `0.5`). Converting it to a coin amount uses the live price. If no price is available, "max" for a native coin is refused rather than guessed. The review shows the sum, for example: `balance 0.0123 − fee 0.0000525 − reserve 0.00025 = 0.0119975 ETH`.

The network fee is counted at the most the network can charge. Any part of it the network doesn't charge also stays in the account. Some networks add their own rules:

- **EVM networks:** the fee is gas × max fee per gas (EIP-1559; BNB Smart Chain uses a plain gas price). Base also charges an L1 data fee, which is included. Arbitrum's gas already contains its L1 cost.
- **TRON:** sending TRX burns bandwidth, which is free if the daily allowance covers it. Sending TRX to an address that has never received TRX adds an activation fee of 1.1 TRX (1 TRX if you have staked bandwidth). USDT also burns energy; the tool measures it by simulating the transfer first, and uses your staked energy before burning TRX.
- **Solana:** an account must keep its rent-exempt minimum, so the reserve is never less than that minimum, read live from the network. Sending USDT/USDC to a wallet that has never held that token creates its token account, which costs a one-time rent the review shows.
- **Bitcoin:** "max" spends every confirmed coin, plus unconfirmed change from your own transactions. The reserve comes back to your account as a change output, at least 546 sats, Bitcoin's dust limit. Incoming coins that are still unconfirmed are included once they confirm. Transactions signal replace-by-fee (RBF).

#### Checks before signing

- Address format and checksum, with a hint when an address belongs to another network. Sending to the zero address, or to the token's own contract, is refused.
- Token transfers are simulated first. A transfer the token contract would reject (for example a blacklisted or frozen address) is refused, and nothing is sent.
- On EVM networks and Bitcoin, an abnormally high fee quote is refused as broken rather than paid. On Solana, the priority fee is capped.
- On EVM networks, a still-pending earlier transaction from the same account is reported, so it isn't replaced by accident.
- On EVM networks and Solana, the balance used for a transfer is read from two independent endpoints, and the lower answer is kept.

## Derivation paths

The accounts are derived exactly as MetaMask derives them, so the same phrase gives the same addresses in both. `i` is the account ID minus 1.

| Network | Path of Account N | Address |
|---|---|---|
| Ethereum, Polygon, BNB Smart Chain, Base, Arbitrum | `m/44'/60'/0'/0/i` | `0x…`, the same on all five networks |
| TRON | `m/44'/195'/0'/0/i` | `T…` |
| Solana | `m/44'/501'/i'/0'` (SLIP-10 ed25519) | base58 |
| Bitcoin | `m/84'/0'/i'`: receive `/0/j`, change `/1/j` | `bc1q…` (BIP-84 native SegWit) |

For Bitcoin, the address shown is the first receive address (`/0/0`), as in MetaMask. Balances and transfers scan the account's receive and change addresses until 5 in a row are unused.

`npm run check` runs a self-test against the published test vectors of each standard. The test suite also cross-checks every network against an independent implementation: viem, TronWeb, a from-spec SLIP-10 and @scure/btc-signer.

Accounts that you imported into MetaMask with a private key, and hardware-wallet accounts, don't come from the phrase, so they don't appear here.

## How the connection stays reliable

Every network has several endpoints from independent operators. All of them were tested; Chainlist's privacy labels and the MetaMask defaults were used to pick them.

| Network | Endpoints | Operators |
|---|---|---|
| Bitcoin | 6 | Blockstream, mempool.space, Bitaroo, BTCScan, Emzy (Esplora API); PublicNode (Bitcoin Core RPC) |
| Ethereum | 8 | PublicNode, Nodies, dRPC, BlockRazor, MEV Blocker, Pocket Network, Tenderly, BlockPI |
| TRON | 3 | PublicNode, TronGrid, TronStack |
| Polygon | 7 | PublicNode, dRPC, QuickNode, Pocket Network, thirdweb, Tenderly, Sentio |
| Solana | 4 | Solana Foundation (2), PublicNode, Pocket Network |
| BNB Smart Chain | 9 | BNB Chain (2), PublicNode, BlockRazor, 48 Club, dRPC, Defibit, Ninicoin, Pocket Network |
| Base | 8 | Base, PublicNode, dRPC, Nodies, Pocket Network, thirdweb, Tenderly, BlockPI |
| Arbitrum One | 7 | Offchain Labs, PublicNode, dRPC, Nodies, Pocket Network, thirdweb, Tenderly |

The full list, with each operator's logging policy, is in [src/config/networks.ts](src/config/networks.ts).

1. **Identity check.** Before an endpoint is used, it must prove it serves the right chain: the chain ID on EVM networks, the genesis block on TRON and Solana, and fixed block hashes on Bitcoin, including the first block after the Bitcoin Cash split. An endpoint that fails is never used again.
2. **Freshness.** Endpoints are probed and compared. An endpoint that trails the others by more than a few blocks, whose newest block is too old, or that claims to be implausibly far ahead of everyone else is set aside.
3. **Ranking and failover.** Healthy endpoints are ranked by latency; an operator that logs less wins a tie. On a timeout, rate limit, server error or malformed answer, the call moves to the next endpoint at once. A refusal by the chain itself, such as insufficient funds or a contract revert, is returned right away, because every honest node would give the same answer.
4. **Hedged reads.** If an endpoint is slow to answer (about three times its usual latency, 1–5 s), the same read also starts on the next endpoint, and the first answer wins. At most three endpoints work on one call; the others are then cancelled.
5. **Circuit breaker.** A failing endpoint is rested and retried automatically. The rest starts at 2 s (10 s after a rate limit) and doubles each time, up to 3 minutes. An endpoint that doesn't offer a method is skipped for that method only.
6. **Load limits.** At most 4 requests are in flight per endpoint, so a public endpoint doesn't start rate-limiting you.
7. **Long sessions.** Endpoint health is re-checked whenever it's more than 60 seconds old, so a long menu session keeps up with endpoints that go down or come back. `check` probes every endpoint, and gives one that timed out a second try with a longer timeout before reporting it.
8. **Broadcasting.** A signed transaction goes to up to three independent operators at once, so one dropping it doesn't matter. On Bitcoin, a Bitcoin Core node test-validates it first (`testmempoolaccept`). On Solana, one endpoint first checks it (preflight), then the others relay it. While the tool waits for confirmation, it re-sends the same signed bytes. Resending the same signed transaction can't send the money twice.
9. **Request safety.** Only HTTPS is used (plain HTTP only for `localhost`). Redirects are refused, so a request and its API key can't be moved to another host. Responses are size-limited, and every request has a timeout. Endpoint URLs are never printed, only their host names, because a URL may contain an API key.

## Your own RPC endpoints (Alchemy and others)

Your endpoints are added in front of the public ones, which stay as automatic fallback.

The easiest way is one Alchemy key in `.env`. It adds Alchemy on all eight networks (`https://<network>.g.alchemy.com/v2/<key>`):

```ini
ALCHEMY_API_KEY=your-key
```

Enable each network in your Alchemy app's dashboard. A network you haven't enabled shows `⚠ Your endpoint … is failing` in `check`, and the public endpoints keep that network working.

You can also give URLs per network, several separated by commas:

```ini
ETHEREUM_RPC_URLS=https://eth-mainnet.g.alchemy.com/v2/<key>,https://another-provider.example/<key>
SOLANA_RPC_URLS=https://solana-mainnet.g.alchemy.com/v2/<key>
BITCOIN_RPC_URLS=esplora:https://my-esplora.example/api,core:https://my-bitcoin-node.example
```

| Variable | Meaning |
|---|---|
| `ETHEREUM_RPC_URLS`, `BSC_RPC_URLS`, `POLYGON_RPC_URLS`, `BASE_RPC_URLS`, `ARBITRUM_RPC_URLS`, `SOLANA_RPC_URLS`, `TRON_RPC_URLS`, `BITCOIN_RPC_URLS` | Your endpoints for that network |
| `PREFER_CUSTOM_RPC` | `true` (default): your healthy endpoints are used before public ones. `false`: all are ranked by speed together |
| `TRONGRID_API_KEY` | Optional TronGrid key; it is only ever sent to `api.trongrid.io` |

- Bitcoin URLs accept an `esplora:` prefix (Esplora REST API, such as a mempool.space or Blockstream instance) or a `core:` prefix (Bitcoin Core JSON-RPC). Without a prefix, a URL ending in `/api` is treated as Esplora and anything else as Bitcoin Core. An Alchemy Bitcoin URL is used both ways: Core RPC and Blockbook.
- Put API keys in the URL path or query, not as `user:password@`.
- `npm run check` shows your endpoints as "(N yours)" and warns when one of them isn't healthy.

## Tokens

| Network | USDT | USDC |
|---|---|---|
| Ethereum | `0xdAC17F958D2ee523a2206206994597C13D831ec7` | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` |
| TRON | `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` | — |
| Polygon | `0xc2132D05D31c914a87C6611C10748AEb04B58e8F` (USDT0) | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` |
| Solana | `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB` | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| BNB Smart Chain | `0x55d398326f99059fF775485246999027B3197955` | `0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d` |
| Base | `0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2` (bridged) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Arbitrum One | `0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9` (USD₮0) | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` |

- USDT and USDC have 6 decimals everywhere except BNB Smart Chain, where both have 18. The tool takes care of this.
- On Polygon, USDC means Circle's native USDC. The older bridged USDC.e (`0x2791…4174`) is a different token and isn't included.
- Tether doesn't issue USDT on Base; the Base token is a bridged USDT.

## Security

- **The phrase controls all the funds.** Keep `.env` private. It is git-ignored; never commit it, share it, or paste it into a chat or website.
- The phrase is read from `.env` without being copied into the process environment, so no program this tool starts can see it. It is never printed or logged. The phrase and the keys derived from it stay in memory for as long as the command runs. Nothing is written to disk.
- A `MNEMONIC` environment variable is used only when `.env` has none.
- Try a new recipient with `--dry-run` first, or with a small amount.
- **Signs of a leaked phrase:** the balance or transfer screen may say that a Solana account "is a token account" or "is owned by the program …". Only someone holding that account's key can change that. If it wasn't you, treat the phrase as compromised and move your funds to a wallet with a new phrase. The same applies if funds move without you.
- **Never use a phrase that has been published,** such as test phrases from documentation. Bots watch those addresses and take anything sent to them within seconds. Balances you may see on them are bait.

## Troubleshooting

| Message or symptom | What to do |
|---|---|
| `MNEMONIC isn't set` | Create `.env` in the `wallet-cli` folder, next to `package.json` (see [Setup](#setup)) |
| `MNEMONIC still holds the example placeholder` | Replace `word1 … word12` with your own words |
| `Word #N … isn't in the BIP-39 English word list` | Check that word's spelling against your backup |
| `MNEMONIC fails the BIP-39 checksum` | Every word is valid, but one is wrong or the order is off |
| Some endpoints time out, or a network shows `⚠`/`✖` | Usually a slow or unstable internet line. The tool retries slow endpoints and switches by itself. Run `npm run check -- --verbose` to see each endpoint, and try again in a minute. Your own endpoint (Alchemy) adds a dedicated connection |
| `mempool.space` fails | Some internet providers block or reset it. The other five Bitcoin sources keep working |
| `rate limited (HTTP 429)` | A public endpoint limited your IP address. It is rested automatically, and the others are used meanwhile |
| `"max" keeps $0.5 worth … but no … price is available` | No price source answered. Try again, or send an exact amount |
| `Not enough … for the network fee` | The account needs the network's coin (ETH, BNB, POL, TRX or SOL) to pay for token transfers |
| A transfer shows "Sent, not confirmed yet" | It was broadcast and will most likely confirm soon. Follow it with the explorer link |

## Tests

```sh
npm run typecheck   # TypeScript, no output when clean
npm test            # 46 offline tests
npm run live-test   # read-only checks against mainnet; nothing is sent
```

- `npm test` runs offline against local mock nodes. It covers derivation for all eight networks against independent implementations, amount maths, endpoint failover, hedging and rate limits. It also runs transfers on every network family end to end (plan, sign, broadcast, follow), mostly with "max", and checks the signed bytes. Finally it runs the transfer command's review, dry run and `--yes` paths.
- `npm run live-test` connects to mainnet. It reads prices and balances, and prepares "max" transfers from well-funded public addresses to a freshly generated wallet, without signing or sending them.

## Project layout

```text
src/
  cli.ts             entry point (checks the Node.js version)
  main.ts            commands and options
  app.ts             settings, key ring, network adapters, prices
  commands/          check, accounts, balance, transfer, menu
  chains/            one adapter per network family: evm, tron, solana, bitcoin
  config/            networks.ts (endpoints, tokens, paths), env.ts (.env)
  core/              endpoint pool, HTTP, JSON-RPC, amounts, prices, terminal output
  wallet/            phrase validation and key derivation
test/                offline tests and mock nodes
scripts/live-test.ts read-only mainnet check
```
