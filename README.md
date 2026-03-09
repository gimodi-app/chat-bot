# @gimodi/chat-bot

An AI chat bot for Gimodi powered by [Ollama](https://ollama.com). Connect it to your server and users can mention it by name to get AI responses in any channel.

## Features

- Responds when mentioned with `@BotName` in any channel or server chat
- Maintains per-channel conversation context for multi-turn conversations
- Persistent OpenPGP identity across restarts (stored in `data/`)
- Auto-reconnects on disconnection with exponential backoff
- Typing indicator while generating a response

## Requirements

- Node.js ≥ 18
- A running Ollama instance with at least one model pulled

## Setup

```bash
npm install
```

Create a `.env` file (or set environment variables):

```env
SERVER_ADDRESS=127.0.0.1:6833
BOT_NAME=ChatBot
SERVER_PASSWORD=

OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_MODEL=llama3.2
OLLAMA_API_KEY=

SYSTEM_PROMPT=You are a helpful chat assistant. Keep responses concise and friendly.
MAX_CONTEXT_MESSAGES=20
MAX_RESPONSE_LENGTH=2000
```

Then run:

```bash
npm start
```

## Configuration

| Variable               | Default                  | Description                                            |
|------------------------|--------------------------|--------------------------------------------------------|
| `SERVER_ADDRESS`       | `127.0.0.1:6833`         | Gimodi server address (host:port)                      |
| `BOT_NAME`             | `ChatBot`                | Nickname the bot connects with                         |
| `SERVER_PASSWORD`      | _(none)_                 | Server password, if required                           |
| `OLLAMA_BASE_URL`      | `http://127.0.0.1:11434` | Ollama API base URL                                    |
| `OLLAMA_MODEL`         | `llama3.2`               | Ollama model to use                                    |
| `OLLAMA_API_KEY`       | _(none)_                 | API key (for hosted Ollama providers)                  |
| `SYSTEM_PROMPT`        | _(see above)_            | System prompt sent to the model                        |
| `MAX_CONTEXT_MESSAGES` | `20`                     | Number of recent messages kept per channel for context |
| `MAX_RESPONSE_LENGTH`  | `2000`                   | Maximum reply length in characters                     |

## Docker

Build and run with Docker:

```shell
docker run \
  -e SERVER_ADDRESS=your.server:6833 \
  -e OLLAMA_BASE_URL=http://host:11434 \
  -v ./data:/app/data \
  gimodi/chat-bot
```


## Identity

On first start the bot generates an OpenPGP key pair and saves it to `data/identity.json`. This gives the bot a persistent identity on the server — roles and permissions assigned to it will survive restarts. Mount `data/` as a volume in Docker to preserve it across container recreations.
