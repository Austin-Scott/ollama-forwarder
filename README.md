# Ollama Forwarder

A lightweight Node.js proxy system for securely forwarding LLM API requests across networks. Consists of two components:

- **Server Gateway** (`server.js`) - Authenticates incoming requests and forwards to a local LLM service
- **Client Proxy** (`client.js`) - Accepts local requests and forwards to a remote gateway with authentication

## Architecture

```
Local App → Client Proxy → [Network] → Server Gateway → LLM Service (Ollama)
  :11434      :11434                        :8080            :11434
```

## Quick Start

### Server Setup

1. Create `server.config.json`:
```json
{
  "PORT": "8080",
  "UPSTREAM_URL": "http://127.0.0.1:11434",
  "PROXY_KEYS": "your-secret-token-here",
  "ALLOW_UNAUTH": "false",
  "CORS_ENABLED": "true",
  "ORIGIN_ALLOW": "*",
  "UPSTREAM_TIMEOUT_MS": "600000",
  "LOG_LEVEL": "info"
}
```

2. Run: `node server.js`

### Client Setup

1. Create `client.config.json`:
```json
{
  "PORT": "11434",
  "UPSTREAM_URL": "https://your-server.example.com:8080",
  "CLIENT_TOKEN": "your-secret-token-here",
  "CORS_ENABLED": "false",
  "ORIGIN_ALLOW": "*",
  "UPSTREAM_TIMEOUT_MS": "600000",
  "IGNORE_TLS_ERRORS": "false",
  "LOG_LEVEL": "info"
}
```

2. Run: `node client.js`

## Configuration

### Server Gateway Options

| Option | Description | Default |
|--------|-------------|---------|
| `PORT` | Port to listen on | `8080` |
| `UPSTREAM_URL` | Local LLM service URL | `http://127.0.0.1:11434` |
| `PROXY_KEYS` | Comma-separated auth tokens | `abc123,def456` |
| `ALLOW_UNAUTH` | Allow requests without valid auth | `false` |
| `CORS_ENABLED` | Enable CORS headers | `true` |
| `ORIGIN_ALLOW` | Allowed origins (`*` or comma-separated) | `*` |
| `UPSTREAM_AUTH` | Auth header to send to upstream | `undefined` |
| `UPSTREAM_TIMEOUT_MS` | Request timeout in milliseconds | `600000` |
| `LOG_LEVEL` | Logging level: silent, error, warn, info, debug | `info` |

### Client Proxy Options

| Option | Description | Default |
|--------|-------------|---------|
| `PORT` | Port to listen on | `11434` |
| `UPSTREAM_URL` | Remote gateway URL | `http://127.0.0.1:8080` |
| `CLIENT_TOKEN` | Auth token for server gateway | `""` |
| `CORS_ENABLED` | Enable CORS headers | `false` |
| `ORIGIN_ALLOW` | Allowed origins (`*` or comma-separated) | `*` |
| `UPSTREAM_AUTH` | Custom auth header to send | `undefined` |
| `UPSTREAM_TIMEOUT_MS` | Request timeout in milliseconds | `600000` |
| `IGNORE_TLS_ERRORS` | Skip TLS certificate validation | `false` |
| `LOG_LEVEL` | Logging level: silent, error, warn, info, debug | `info` |

## Configuration Methods

Configuration can be set via:

1. **Config files** (JSON with `//` and `/* */` comments supported)
   - Server: `server.config.json`
   - Client: `client.config.json`

2. **Environment variables** (override config file values)
   ```bash
   PORT=8080 CLIENT_TOKEN=secret node client.js
   ```

3. **Custom config file path**
   ```bash
   CONFIG=/path/to/my-config.json node client.js
   ```

## Health Checks

Both components expose health check endpoints:
- `/health`
- `/status`
- `/healthz`

Returns: `{"ok": true, "role": "client|server", "upstream": "..."}`

## Security Features

- **Token-based authentication** - Server validates Bearer tokens or X-API-Key headers
- **Timing-safe token comparison** - Prevents timing attacks
- **TLS support** - HTTPS connections with optional certificate validation bypass
- **Hop-by-hop header filtering** - Removes proxy-specific headers
- **X-Forwarded headers** - Preserves client IP and protocol information

## Use Cases

### Behind Corporate Firewall
Set `IGNORE_TLS_ERRORS: "true"` on the client to connect through corporate proxies with self-signed certificates.

### Remote LLM Access
Run the server gateway on a machine with GPU access, and connect clients from laptops/workstations across the network.

### API Key Management
Centralize authentication at the gateway level - clients don't need individual LLM API keys.

## Requirements

- Node.js 18+ (uses native `fetch` API)

## License

MIT