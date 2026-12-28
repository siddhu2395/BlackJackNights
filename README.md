# Blackjack Night

Self-hosted multiplayer blackjack for a home game. Everyone opens a link on their phone, one person
hosts a table, friends buy in, and the app deals. One of the players is the **dealer and the bank**:
they pay every win and collect every loss, and the button rotates to the next seat every 8 rounds
(configurable). Anyone at the table can end the game, which locks balances and shows who pays whom.
Finished games stay in history for 30 days. The host can close a lobby that never got going (anyone can
close one nobody bought into), and any table untouched for 6 hours closes itself: an idle lobby is
removed, an idle running game is ended with a normal summary so nothing is lost.

## House rules (defaults, host can change per table)

| Rule | Default |
| --- | --- |
| Minimum buy-in | $5 (hard floor, cannot go lower) |
| Minimum bet | $1 |
| Dealer rotates every | 8 rounds |
| Blackjack pays | 3 to 2 |
| Dealer on soft 17 | stands |
| Double down | any first two cards |
| Split | pairs of equal value, up to 4 hands, split aces get one card |
| Shoe | 6 decks, reshuffled at the cut card |

The dealer's stack can go negative during the game. The final summary nets everyone against their
buy-ins and matches equal debts and credits first. With up to 20 unmatched balances, it finds
the fewest transfers. Above that limit, it pays the largest remaining credits first.

## Running it on the Ubuntu server (sidwalaub01)

### 1. Copy the project

```bash
scp -r Black_jack sidwalaub01:/opt/blackjack
```

### 2. Build and start with Docker

```bash
cd /opt/blackjack && docker compose up -d --build
```

The container listens on `127.0.0.1:3000` only. Game data lives in the `blackjack-data` volume.
Check it with:

```bash
curl -s http://127.0.0.1:3000/healthz
```

### 3. Put a reverse proxy in front for the domain

**Caddy** (what sidwalaub01 runs): append `deploy/Caddyfile.snippet` to the Caddyfile and reload.
Caddy handles WebSockets and the forwarded-proto header by itself.

**nginx** alternative:

```bash
sudo cp deploy/nginx.conf /etc/nginx/sites-available/blackjack.sidwalalabs.uk
sudo ln -s /etc/nginx/sites-available/blackjack.sidwalalabs.uk /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Point `www.blackjack.sidwalalabs.uk` at the server's VPN address in your DNS (or in the VPN's DNS
if the zone is internal). Over the VPN, plain `http://` already works at this point.

### 4. HTTPS (recommended so phones don't complain)

If the domain resolves publicly you can use certbot with a DNS challenge even though the site itself
is only reachable through the VPN:

```bash
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d www.blackjack.sidwalalabs.uk -d blackjack.sidwalalabs.uk
```

If the zone is internal only, use `certbot certonly --manual --preferred-challenges dns` or a
self-signed cert; the app sets the `Secure` cookie flag automatically when it sees
`X-Forwarded-Proto: https`.

### Without Docker

```bash
sudo apt install nodejs   # needs Node 22.13 or newer (node:sqlite is built in)
cd /opt/blackjack && npm ci --omit=dev
sudo useradd -r -s /usr/sbin/nologin blackjack && sudo mkdir -p /var/lib/blackjack && sudo chown blackjack /var/lib/blackjack
sudo cp deploy/blackjack.service /etc/systemd/system/ && sudo systemctl enable --now blackjack
```

## How a night goes

1. Everyone opens the link and enters a name plus a 4-digit PIN. The first visit creates the player.
2. The host taps **Host a new table**, tweaks the rules if wanted, and shares the code or invite link.
   The host can also add registered players from a dropdown; they see the invite on their home screen.
3. Players buy in (minimum $5). Host taps **Start game**. Seat 1 deals first.
4. Each round: players bet, the dealer taps **Deal**, players hit/stand/double/split on their phones,
   the dealer's hand plays itself (stands on 17), balances update, dealer taps **Next round**.
   If the dealer leaves before the deal, all bets are refunded and the next dealer takes over.
5. Anyone can **Rebuy** between rounds or **Cash out** to leave. Latecomers join with the code mid-game.
6. Anyone can tap **End game**. Players finish any dealt round first. If the table goes idle,
   remaining hands stand. The summary shows buy-ins, cash-outs, nets, and who pays whom.
7. **Past games** on the home screen lists every finished game from the last 30 days with round-by-round detail.

## Development

```bash
npm install
npm run dev      # http://localhost:3000, restarts on change
npm test         # rules engine and state machine tests
```

Environment variables: `PORT` (3000), `HOST` (0.0.0.0), `DATA_DIR` (./data), `HISTORY_DAYS` (30), `IDLE_HOURS` (6, auto-close timeout).

## Layout

- `server/engine.js` pure blackjack rules: shoe, hand values, settlement
- `server/game.js` table state machine: lobby, betting, play, dealer rotation, end-of-game summary
- `server/manager.js` live games in memory, persisted to SQLite after every action, restored on restart
- `server/api.js` REST: auth, create/join games, history
- `server/ws.js` WebSocket hub that pushes the table state to every connected phone
- `public/` single-page UI (no build step)
