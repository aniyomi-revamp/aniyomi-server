<div align="center">

# Aniyomi Sync Server

### Keep your watch and read progress in sync across your devices.
A self-hosted way to keep [Aniyomi Revamp](https://github.com/aniyomi-revamp/aniyomi) progress in sync between your devices.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-818cf8?labelColor=27303D)](LICENSE)
[![Docker](https://img.shields.io/badge/docker-ready-0db7ed?labelColor=27303D&logo=docker&logoColor=FFFFFF)](Dockerfile)

</div>

## Features

* Sync your library progress between your phone and your tablet, over your local network or through this server.
* Only the state you care about travels: watched episodes, where you stopped, read chapters, bookmarks and categories.
* Nothing else is stored, no content, no metadata, no account.
* Devices exchange only what changed, so an offline device catches up in one round trip.
* Password protected pairing and signed requests.
* Live updates while the app is open.

## Getting started

```bash
docker compose up -d --build
docker logs -f aniyomi-sync
```

Look for `pairing password:` in the logs, then add the address from the app, under **Sync → Manual connection** (`http://host:8787`, or your own domain behind a reverse proxy).

Running it from source:

```bash
npm install
npm run dev
```

`npm run build && npm start` runs the compiled server.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | HTTP and WebSocket port |
| `HOST` | `0.0.0.0` | bind address |
| `STATE_DIR` | `data` | where devices and progress are stored |
| `PAIRING_PASSWORD` | generated | password a new device must send to pair |

Progress is stored as small JSON files under `STATE_DIR`, one per entry, so you can read them and back them up easily.

## Contributing

Pull requests are welcome. For major changes, please open an issue first to discuss what you would like to change.

### License

Apache-2.0, see [LICENSE](LICENSE).
