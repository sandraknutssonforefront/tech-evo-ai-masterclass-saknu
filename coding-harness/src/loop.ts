import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import OpenAI from "openai";

type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ToolHandler = (input: unknown) => Promise<string>;

const workingDirectory = resolve(process.cwd());

const toolDefinitions: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file as UTF-8 text.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "Create or overwrite a file inside the working directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description: "Replace one exact occurrence of text in a file inside the working directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldText: { type: "string" },
          newText: { type: "string" },
        },
        required: ["path", "oldText", "newText"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a shell command in an operating-system sandbox.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getStringArgument(input: unknown, key: string): string {
  if (!isRecord(input) || typeof input[key] !== "string") {
    throw new Error(`Expected "${key}" to be a string.`);
  }
  return input[key];
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error["code"] === code;
}

function isPathInsideDirectory(directory: string, candidate: string): boolean {
  const pathFromDirectory = relative(directory, candidate);
  return (
    pathFromDirectory === "" ||
    (pathFromDirectory !== ".." &&
      !pathFromDirectory.startsWith(`..${sep}`) &&
      !isAbsolute(pathFromDirectory))
  );
}

async function findExistingRealPath(path: string): Promise<string> {
  let candidate = path;
  while (true) {
    try {
      return await realpath(candidate);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;

      try {
        await lstat(candidate);
        throw new Error(`Cannot safely resolve path through a dangling symlink: ${candidate}`);
      } catch (statError) {
        if (!hasErrorCode(statError, "ENOENT")) throw statError;
      }

      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

async function getWritablePath(requestedPath: string): Promise<string | null> {
  const targetPath = resolve(workingDirectory, requestedPath);
  if (!isPathInsideDirectory(workingDirectory, targetPath)) return null;

  const [realWorkingDirectory, realExistingPath] = await Promise.all([
    realpath(workingDirectory),
    findExistingRealPath(targetPath),
  ]);
  if (!isPathInsideDirectory(realWorkingDirectory, realExistingPath)) return null;
  return targetPath;
}

function createSandboxProfile(directory: string): string {
  const escapedDirectory = directory
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  return `(version 1)\n(allow default)\n(deny file-write* (require-not (subpath "${escapedDirectory}")))`;
}

async function runSandboxedCommand(command: string): Promise<string> {
  const realWorkingDirectory = await realpath(workingDirectory);
  let executable: string;
  let arguments_: string[];

  if (process.platform === "darwin") {
    executable = "sandbox-exec";
    arguments_ = [
      "-p",
      createSandboxProfile(realWorkingDirectory),
      "/bin/sh",
      "-c",
      command,
    ];
  } else if (process.platform === "linux") {
    executable = "bwrap";
    arguments_ = [
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--bind",
      realWorkingDirectory,
      realWorkingDirectory,
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--chdir",
      realWorkingDirectory,
      "/bin/sh",
      "-c",
      command,
    ];
  } else {
    throw new Error(
      `Bash is disabled because no filesystem sandbox is configured for ${process.platform}.`,
    );
  }

  return new Promise<string>((resolveOutput) => {
    execFile(
      executable,
      arguments_,
      { cwd: realWorkingDirectory, encoding: "utf8" },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`.trim();
        if (error) {
          resolveOutput(
            `${output || error.message}\nCommand exited with code ${error.code ?? "unknown"}.`,
          );
          return;
        }
        resolveOutput(output || "(no output)");
      },
    );
  });
}

const toolHandlers: Record<string, ToolHandler> = {
  read: async (input) => readFile(getStringArgument(input, "path"), "utf8"),
  write: async (input) => {
    const requestedPath = getStringArgument(input, "path");
    const content = getStringArgument(input, "content");
    const path = await getWritablePath(requestedPath);
    if (path === null) {
      return `Refused: write path is outside the working directory: ${requestedPath}`;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
    return `write: wrote ${content.length} bytes to ${path}`;
  },
  edit: async (input) => {
    const requestedPath = getStringArgument(input, "path");
    const oldText = getStringArgument(input, "oldText");
    const newText = getStringArgument(input, "newText");
    const path = await getWritablePath(requestedPath);
    if (path === null) {
      return `Refused: edit path is outside the working directory: ${requestedPath}`;
    }
    const content = await readFile(path, "utf8");
    const firstOccurrence = content.indexOf(oldText);
    if (firstOccurrence < 0 || content.indexOf(oldText, firstOccurrence + 1) >= 0) {
      throw new Error("oldText must appear exactly once in the file.");
    }
    await writeFile(
      path,
      `${content.slice(0, firstOccurrence)}${newText}${content.slice(firstOccurrence + oldText.length)}`,
      "utf8",
    );
    return `edit: updated ${path}`;
  },
  bash: async (input) => runSandboxedCommand(getStringArgument(input, "command")),
};

async function sendMessages(
  conversation: Message[],
): Promise<OpenAI.Chat.Completions.ChatCompletionMessage> {
  const apiKey = process.env["OPENROUTER_API_KEY"];
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set.");

  const client = new OpenAI({
    apiKey,
    baseURL: "https://openrouter.ai/api/v1",
  });
  const completion = await client.chat.completions.create({
    model: "deepseek/deepseek-v4-flash",
    max_tokens: 4000,
    messages: conversation,
    tools: toolDefinitions,
    tool_choice: "auto",
  });
  const message = completion.choices[0]?.message;
  if (!message) throw new Error("The model returned no assistant message.");
  return message;
}

async function executeToolCall(
  toolCall: OpenAI.Chat.Completions.ChatCompletionMessageToolCall,
): Promise<string> {
  if (toolCall.type !== "function") {
    return `Error: Unsupported tool call type: ${toolCall.type}`;
  }

  const tool = toolHandlers[toolCall.function.name];
  if (!tool) return `Error: Unknown tool: ${toolCall.function.name}`;

  let input: unknown;
  try {
    input = JSON.parse(toolCall.function.arguments);
  } catch (error) {
    return `Error: Invalid JSON arguments: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }

  try {
    return await tool(input);
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function isMessage(value: unknown): value is Message {
  if (!isRecord(value)) return false;

  if (value["role"] === "system" || value["role"] === "user") {
    return typeof value["content"] === "string";
  }

  if (value["role"] === "tool") {
    return (
      typeof value["tool_call_id"] === "string" &&
      typeof value["content"] === "string"
    );
  }

  if (value["role"] !== "assistant") return false;
  if (
    value["content"] !== undefined &&
    value["content"] !== null &&
    typeof value["content"] !== "string"
  ) {
    return false;
  }
  if (value["tool_calls"] === undefined) return true;
  return (
    Array.isArray(value["tool_calls"]) &&
    value["tool_calls"].every(
      (toolCall) =>
        isRecord(toolCall) &&
        toolCall["type"] === "function" &&
        typeof toolCall["id"] === "string" &&
        isRecord(toolCall["function"]) &&
        typeof toolCall["function"]["name"] === "string" &&
        typeof toolCall["function"]["arguments"] === "string",
    )
  );
}

function getOperatingSystem(): string {
  switch (process.platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return process.platform;
  }
}

function isGitRepository(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      { cwd: process.cwd(), encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout.trim() === "true");
          return;
        }

        if (error.code === 128 && stderr.includes("not a git repository")) {
          resolve(false);
          return;
        }

        reject(
          new Error(
            `Unable to determine whether the working directory is a git repository: ${
              stderr.trim() || error.message
            }`,
          ),
        );
      },
    );
  });
}

async function readProjectInstructions(): Promise<string | null> {
  try {
    return await readFile(join(process.cwd(), "AGENTS.md"), "utf8");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }

    throw error;
  }
}

function getLocalDate(): string {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

async function createSystemPrompt(): Promise<string> {
  const gitRepository = await isGitRepository();
  const projectInstructions = await readProjectInstructions();

  return `You are a coding assistant operating inside a coding agent harness. Help users inspect files, run commands, and modify code.
<tools>
- read: Read a file's contents. Arguments: { "path": string }.
- write: Create or overwrite a file inside the working directory. Arguments: { "path": string, "content": string }.
- edit: Replace one exact occurrence of text in a file inside the working directory. Arguments: { "path": string, "oldText": string, "newText": string }.
- bash: Run a shell command in an operating-system sandbox. Arguments: { "command": string }.

Use the provided tools when you need to inspect or change files or run commands. The harness enforces the working-directory restriction for write and edit, and runs bash in a filesystem sandbox. If no tool is needed, answer normally.
</tools>

<cwd>
${workingDirectory.replace(/\\/g, "/")}
</cwd>

<environment>
Current date: ${getLocalDate()}
Operating system: ${getOperatingSystem()}
Working directory is a git repository: ${gitRepository ? "yes" : "no"}
</environment>
${
  projectInstructions === null
    ? ""
    : `<project_instructions>\n${projectInstructions}\n</project_instructions>`
}
`;
}

const resumeArgumentIndex = process.argv.indexOf("--resume");
const resumeLogPath =
  resumeArgumentIndex >= 0
    ? process.argv[resumeArgumentIndex + 1] || "session.jsonl"
    : null;
const sessionLogPath = resumeLogPath ?? "session.jsonl";
const conversation: Message[] = [];

async function logMessage(message: Message): Promise<void> {
  await appendFile(sessionLogPath, `${JSON.stringify(message)}\n`, "utf8");
}

function shortenTerminalText(text: string, maxLength = 500): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}... (${text.length} chars total)`;
}

async function runLoop(prompt: string): Promise<void> {
  const userMessage: Message = { role: "user", content: prompt };
  conversation.push(userMessage);
  await logMessage(userMessage);
  while (true) {
    const reply = await sendMessages(conversation);
    conversation.push(reply);
    await logMessage(reply);
    if (reply.content) console.log(reply.content);

    const toolCalls = reply.tool_calls ?? [];
    if (toolCalls.length === 0) break;

    for (const toolCall of toolCalls) {
      const output = await executeToolCall(toolCall);
      const toolMessage: Message = {
        role: "tool",
        tool_call_id: toolCall.id,
        content: output,
      };
      conversation.push(toolMessage);
      await logMessage(toolMessage);
      console.log(shortenTerminalText(output));
    }
  }
}

async function main(): Promise<void> {
  if (resumeLogPath) {
    const log = await readFile(resumeLogPath, "utf8");
    for (const [lineNumber, line] of log.split("\n").entries()) {
      if (!line.trim()) continue;

      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch (error) {
        throw new Error(
          `Invalid JSON in ${resumeLogPath} at line ${lineNumber + 1}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      if (!isMessage(message)) {
        throw new Error(
          `Invalid message in ${resumeLogPath} at line ${lineNumber + 1}`,
        );
      }

      conversation.push(message);
    }

    if (conversation.length === 0) {
      throw new Error(`Session log is empty: ${resumeLogPath}`);
    }
  } else {
    await writeFile(sessionLogPath, "", "utf8");
    conversation.push({ role: "system", content: await createSystemPrompt() });
    await logMessage(conversation[0]!);
  }

  process.stdin.setEncoding("utf8");
  process.stdout.write("> ");
  for await (const chunk of process.stdin as AsyncIterable<string>) {
    const prompt = chunk.trim();
    if (prompt) await runLoop(prompt);
    process.stdout.write("> ");
  }
}

await main();
