# Coding harness

[`src/loop.ts`](src/loop.ts) is the starting point for the coding agent lab. It is a complete coding agent in 98 lines. The agent sends your prompt to a model through OpenRouter. If the model asks to use a tool, the agent runs it and sends the result back. When the model replies without asking for a tool, the current turn ends. The agent shows the `>` prompt and waits for your next message.

## Run the starter

Use Node.js 22.19 or later. Set your OpenRouter API key in the terminal:

```sh
export OPENROUTER_API_KEY='YOUR_LAB_KEY'
```

Install the harness dependencies from the repository root:

```sh
npm install --prefix coding-harness
```

Then start the agent from the repository root:

```sh
node coding-harness/src/loop.ts
```

The harness writes each message to `session.jsonl` as it happens. Open this JSONL
file in a second terminal to inspect the system prompt, prompts, replies, and tool
results while the agent is running.

At startup, the system prompt includes the current date, operating system, and
whether the working directory is inside a Git repository. If `AGENTS.md` exists
in the working directory, its contents are included as project instructions.
The model uses native function calling through the OpenAI SDK. The `write` and
`edit` tools reject paths outside the working directory, and `bash` runs in an
OS filesystem sandbox (`sandbox-exec` on macOS, Bubblewrap on Linux).

Resume a session by passing its JSONL log:

```sh
node coding-harness/src/loop.ts --resume session.jsonl
```

The harness loads all messages from the log and appends new messages to the same
file. The log is the source of truth for the resumed conversation.

To exit the agent, press Ctrl+D at the `>` prompt.
