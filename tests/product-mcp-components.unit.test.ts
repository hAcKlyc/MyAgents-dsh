import * as NativeToolExecutor from "@deepseek-ai/dsh-tool-executor-native";
import { executeToolFixture } from "@deepseek-ai/dsh-tool-testkit";
import type { ExtensionSnapshot } from "@myagents-dsh/protocol";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { modelToolNames } from "@myagents-dsh/protocol";
import { Context } from "@deepseek-ai/cordis";
import { ToolCallId } from "@deepseek-ai/dsh-llm";
import { ToolRuntime } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import {
  SubprocessRuntime,
  type SubprocessHandle,
  type SubprocessSpawnSpec,
  type SubprocessTerminalHandle,
} from "@deepseek-ai/dsh-subprocess";
import {
  ProductComponentService,
  type ComponentPrepareAuthority,
  type ProductComponentServiceController,
} from "@myagents-dsh/component-runtime";
import {
  createMcpComponentCompiler,
  createManagedMcpConnectionFactory,
  type McpConnection,
  type McpConnectionFactory,
  type McpConnectionFactoryInput,
  type McpListedTool,
} from "@myagents-dsh/components-mcp";
import { createSdkMcpConnectionFactory, type SdkMcpTransportFactory } from "@myagents-dsh/components-mcp/sdk";
import {
  LATEST_PROTOCOL_VERSION,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import type { HostCredentialProviderController } from "@myagents-dsh/host-ports";
import {
  CANONICAL_TOOL_CONTRACT_SHA256,
  CANONICAL_TOOL_NAMES,
  effectiveToolCatalogDigest,
  extensionSnapshotDigest,
  type EffectiveToolCatalogSnapshot,
} from "@myagents-dsh/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";

const contexts: Context[] = [];

class FixtureManagedSubprocess extends SubprocessRuntime {
  readonly methods: string[] = [];
  spawnSpec: SubprocessSpawnSpec | undefined;

  terminalEnvironment(): Promise<{ platform: "posix" }> {
    return Promise.resolve({ platform: "posix" });
  }

  resolveExecutable(command: string): Promise<string> {
    return Promise.resolve(`/approved/${command}`);
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawnSpec = spec;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let input = "";
    let exited = false;
    let settle: ((value: { exitCode: number | null; signal: NodeJS.Signals | null }) => void) | undefined;
    const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      settle = resolve;
    });
    const terminate = (): void => {
      if (exited) return;
      exited = true;
      stdout.end();
      settle?.({ exitCode: 0, signal: null });
    };
    stdin.on("data", (chunk: Buffer | string) => {
      input += chunk.toString();
      for (;;) {
        const newline = input.indexOf("\n");
        if (newline < 0) break;
        const line = input.slice(0, newline);
        input = input.slice(newline + 1);
        const request = JSON.parse(line) as JSONRPCMessage;
        if (!("method" in request)) continue;
        this.methods.push(request.method);
        if (!("id" in request)) continue;
        const result = request.method === "initialize"
          ? {
              capabilities: { tools: {} },
              protocolVersion: LATEST_PROTOCOL_VERSION,
              serverInfo: { name: "managed-fixture", version: "1.0.0" },
            }
          : request.method === "tools/list"
            ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "managed result" }], isError: false };
        queueMicrotask(() => stdout.write(`${JSON.stringify({
          id: request.id,
          jsonrpc: "2.0",
          result,
        })}\n`));
      }
    });
    stdin.on("finish", terminate);
    return Object.freeze({
      collected: Object.freeze({}),
      control: undefined,
      done,
      pid: 123,
      stderr: undefined,
      stdin,
      stdout,
      terminate,
      waitForExit: (signal?: AbortSignal) => exited
        ? Promise.resolve(true)
        : signal === undefined
          ? done.then(() => true)
          : Promise.resolve(false),
    });
  }

  spawnTerminal(): Promise<SubprocessTerminalHandle> {
    return Promise.reject(new Error("terminal subprocess is outside this fixture"));
  }
}

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map((context) => context.fiber.dispose()));
  vi.unstubAllGlobals();
});

const catalog = (): EffectiveToolCatalogSnapshot => {
  const authority = Object.freeze({
    formatVersion: 1 as const,
    contractSha256: CANONICAL_TOOL_CONTRACT_SHA256,
    implementationCatalog: modelToolNames(CANONICAL_TOOL_NAMES),
    effectiveTools: modelToolNames(CANONICAL_TOOL_NAMES),
    revision: "canonical-tools-v1",
    diagnostics: Object.freeze(modelToolNames(CANONICAL_TOOL_NAMES).map((tool) => Object.freeze({ tool, available: true }))),
  });
  return Object.freeze({ ...authority, digest: effectiveToolCatalogDigest(authority) });
};

const snapshot = (revision: string, includeMcp = true, id = "fixture"): ExtensionSnapshot => {
  const authority = {
    formatVersion: 1 as const,
    revision,
    components: includeMcp ? [Object.freeze({
      id,
      enabled: true,
      kind: "mcp" as const,
      descriptor: Object.freeze({ transport: "http" as const, url: "https://mcp.example.test/rpc" }),
    })] : [],
    resources: [],
    skillSourcePolicy: { revision: "skills-v1", roots: [] },
    mcpLaunchPolicy: { revision: "mcp-launch-v1", profiles: [] },
  };
  return Object.freeze({ ...authority, digest: extensionSnapshotDigest(authority) });
};

describe("generation-owned MCP component compiler", () => {
  it.each(["connection", "tool-list", "tool-validation"])("reports the %s preparation stage without exposing connection errors", async (stage) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const root = new Context();
    contexts.push(root);
    const close = vi.fn(() => Promise.resolve());
    const secret = "secret-canary";
    const connection: McpConnection = {
      close, callTool: () => Promise.resolve({ content: [] }),
      listTools: () => stage === "tool-list" ? Promise.reject(new Error(`Bearer ${secret}`))
        : Promise.resolve([{ name: "invalid name", inputSchema: { type: "object" }, description: secret }]),
    };
    const compiler = createMcpComponentCompiler({ context: root, connectionFactory: {
      connect: () => stage === "connection" ? Promise.reject(new Error(`password=${secret}`)) : Promise.resolve(connection),
    } });
    const source = snapshot(`diagnostic-${stage}`);
    const [component] = source.components;
    if (component === undefined) throw new Error("MCP fixture component is missing");
    const signal = new AbortController().signal;
    await expect(compiler.prepare(component, source, signal, {
      componentId: component.id, componentGenerationId: `${source.revision}:${source.digest}`, signal,
      assertCurrent: () => undefined, assertToolExecution: () => undefined, authorizeToolExecution: () => Promise.resolve(),
    })).rejects.toThrow();
    expect(warning).toHaveBeenCalledWith("[dsh:mcp-prepare]", JSON.stringify({
      componentId: "fixture", stage, reason: stage === "tool-validation" ? "validation_failed" : "operation_failed",
    }));
    expect(JSON.stringify(warning.mock.calls)).not.toContain(secret);
    expect(close).toHaveBeenCalledTimes(stage === "connection" ? 0 : 1);
  });

  it("runs approved stdio profiles through the managed DSH subprocess Provider", async () => {
    const root = new Context();
    contexts.push(root);
    await root.plugin(FixtureManagedSubprocess);
    const factory = createManagedMcpConnectionFactory(root, Object.freeze({
      networkFetch: () => Promise.reject(new Error("stdio fixture must not use network")),
    }));
    const signal = new AbortController().signal;
    const connection = await factory.connect({
      descriptor: { transport: "stdio", launchProfileRef: "fixture" },
      launchProfile: Object.freeze({
        argv: Object.freeze(["fixture-mcp", "--stdio"]),
        cwd: "/approved/workspace",
      }),
      material: Object.freeze({ FIXTURE_MODE: "1", MCP_TOKEN: "fixture-secret" }),
      serverId: "fixture",
      signal,
    });
    await expect(connection.listTools(signal)).resolves.toMatchObject([{ name: "echo" }]);
    await expect(connection.callTool("echo", Object.freeze({}), signal)).resolves.toMatchObject({
      content: [{ text: "managed result", type: "text" }],
    });
    await connection.close();
    const runtime = root.subprocess as FixtureManagedSubprocess;
    expect(runtime.methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(runtime.spawnSpec).toMatchObject({
      argv: ["/approved/fixture-mcp", "--stdio"],
      cwd: "/approved/workspace",
      env: { FIXTURE_MODE: "1", MCP_TOKEN: "fixture-secret" },
      stdio: { stdin: "pipe", stdout: "pipe" },
    });
  });

  it.each(["local-tools", "playwright"])("binds %s to the exact stdio launch profile and bounds browser discovery", async (id) => {
    const root = new Context();
    contexts.push(root);
    let observedProfile: unknown;
    const gate = Promise.withResolvers<undefined>();
    let connections = 0;
    const close = vi.fn(() => Promise.resolve());
    const factory: McpConnectionFactory = Object.freeze({
      connect: (input: McpConnectionFactoryInput) => {
        observedProfile = input.launchProfile;
        connections += 1;
        if (id !== "playwright") gate.resolve(undefined);
        return gate.promise.then(() => Object.freeze({
          callTool: () => Promise.resolve({ content: [] }),
          close,
          listTools: () => Promise.resolve([{ name: "echo", inputSchema: { type: "object" } }]),
        }));
      },
    });
    const component = Object.freeze({
      id,
      enabled: true,
      kind: "mcp" as const,
      descriptor: Object.freeze({ transport: "stdio" as const, launchProfileRef: "local-profile" }),
    });
    const snapshotAuthority = {
      formatVersion: 1 as const,
      revision: "stdio-extension-v1",
      components: [component],
      resources: [],
      skillSourcePolicy: { revision: "skills-v1", roots: [] },
      mcpLaunchPolicy: {
        revision: "mcp-launch-v1",
        profiles: [{ ref: "local-profile", argv: ["node", "server.mjs"], cwd: "/workspace" }],
      },
    };
    const extension = Object.freeze({
      ...snapshotAuthority,
      digest: extensionSnapshotDigest(snapshotAuthority),
    });
    const authority: ComponentPrepareAuthority = Object.freeze({
      assertCurrent: vi.fn(),
      assertToolExecution: vi.fn(),
      authorizeToolExecution: vi.fn(() => Promise.resolve()),
      componentGenerationId: `stdio-extension-v1:${extension.digest}`,
      componentId: component.id,
      signal: new AbortController().signal,
    });

    const compiler = createMcpComponentCompiler({ connectionFactory: factory, context: root });
    let plan = await compiler.prepare(component, extension, authority.signal, authority);
    if (id === "playwright") {
      expect(plan).toMatchObject({ status: "degraded", reason: "mcp_browser_preparing", contributions: [] });
      expect(authority.signal.aborted).toBe(false);
      gate.resolve(undefined);
      await plan.browserPreparation;
      const next = { ...snapshotAuthority, revision: "stdio-v2" };
      const replacement = await compiler.prepare(component, { ...next, digest: extensionSnapshotDigest(next) },
        authority.signal, { ...authority, componentGenerationId: "stdio-v2" });
      expect(replacement.status).toBe("ready");
      expect(connections).toBe(1);
      await plan.dispose();
      expect(close).not.toHaveBeenCalled();
      plan = replacement;
    }
    expect(observedProfile).toEqual({
      ref: "local-profile",
      argv: ["node", "server.mjs"],
      cwd: "/workspace",
    });
    await plan.dispose();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["https://mcp.example.test/rpc", "http://localhost:3000/rpc", "http://127.0.0.1:45678/rpc", "http://[::1]:3000/rpc", "http://192.168.1.2:8080/rpc", "http://mcp.internal:8080/rpc"])("runs configured HTTP %s with connection-scoped headers", async (endpoint) => {
    const root = new Context();
    contexts.push(root);
    const requests: Array<Readonly<{ method: string; url: string; authorization: string | null }>> = [];
    const networkFetch = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      requests.push(Object.freeze({
        authorization: headers.get("authorization"),
        method,
        url,
      }));
      if (method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      if (typeof init?.body !== "string") return Promise.reject(new Error("fixture expected a JSON body"));
      const message = JSON.parse(init.body) as JSONRPCMessage;
      if (!("method" in message)) return Promise.reject(new Error("fixture expected an MCP request"));
      if (!("id" in message)) return Promise.resolve(new Response(null, { status: 202 }));
      const result = message.method === "initialize"
        ? {
            capabilities: { tools: {} },
            protocolVersion: LATEST_PROTOCOL_VERSION,
            serverInfo: { name: "http-fixture", version: "1.0.0" },
          }
        : message.method === "tools/list"
          ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "http result" }], isError: false };
      return Promise.resolve(new Response(JSON.stringify({ id: message.id, jsonrpc: "2.0", result }), {
        headers: { "content-type": "application/json", "mcp-session-id": "fixture-session" },
        status: 200,
      }));
    });
    const factory = createManagedMcpConnectionFactory(root, Object.freeze({
      networkFetch,
    }));
    const signal = new AbortController().signal;
    const connection = await factory.connect({
      descriptor: { transport: "http", url: endpoint },
      material: Object.freeze({ Authorization: "Bearer fixture" }),
      serverId: "fixture",
      signal,
    });
    await expect(connection.listTools(signal)).resolves.toMatchObject([{ name: "echo" }]);
    await expect(connection.callTool("echo", Object.freeze({}), signal)).resolves.toMatchObject({
      content: [{ text: "http result", type: "text" }],
    });
    await connection.close();
    expect(requests.map(({ method }) => method)).toEqual(["POST", "POST", "POST", "POST", "DELETE"]);
    expect(requests.every(({ authorization, url }) => authorization === "Bearer fixture"
      && url === endpoint)).toBe(true);
  });

  it.each([false, true])("reinitializes an expired browser session on the next call without replay (drift=%s)", async (drift) => {
    const root = new Context();
    contexts.push(root);
    let generation = 0;
    const calls: string[] = [];
    const factory = createManagedMcpConnectionFactory(root, {
      networkFetch: (_input, init) => {
        if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
        if (typeof init?.body !== "string") throw new Error("Missing JSON body");
        const message = JSON.parse(init.body) as JSONRPCMessage;
        if (!("method" in message) || !("id" in message)) return Promise.resolve(new Response(null, { status: 202 }));
        if (message.method === "initialize") {
          expect(new Headers(init.headers).has("mcp-session-id")).toBe(false);
          generation++;
        }
        if (message.method === "tools/call") {
          calls.push(String(new Headers(init.headers).get("mcp-session-id")));
          if (generation === 1) return Promise.resolve(new Response(null, { status: 404 }));
        }
        const result = message.method === "initialize"
          ? { capabilities: { tools: {} }, protocolVersion: LATEST_PROTOCOL_VERSION, serverInfo: { name: "fixture", version: "1" } }
          : message.method === "tools/list"
            ? { tools: [{ name: generation > 1 && drift ? "changed" : "snapshot", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "fresh" }] };
        return Promise.resolve(Response.json({ id: message.id, jsonrpc: "2.0", result }, {
          headers: { "mcp-session-id": `session-${generation}` },
        }));
      },
    });
    const signal = new AbortController().signal;
    const connection = await factory.connect({
      descriptor: { transport: "http", url: "http://127.0.0.1:1234/mcp/playwright" },
      material: {}, serverId: "myagents-browser", signal,
    });
    await connection.listTools(signal);
    await expect(connection.callTool("snapshot", {}, signal)).rejects.toThrow("404");
    expect(calls).toEqual(["session-1"]);
    const next = connection.callTool("snapshot", {}, signal);
    if (drift) await expect(next).rejects.toThrow("catalog changed");
    else await expect(next).resolves.toMatchObject({ content: [{ text: "fresh" }] });
    expect(calls).toEqual(drift ? ["session-1"] : ["session-1", "session-2"]);
    await connection.close();
  });

  it.each([false, true])("keeps SSE GET/POST in the injected network owner (cross-origin=%s)", async crossOrigin => {
    const root = new Context(); contexts.push(root);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const methods: string[] = [];
    const networkFetch = vi.fn((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET"; methods.push(method);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic");
      if (method === "GET") {
        const body = new ReadableStream<Uint8Array>({ start(controller) {
          stream = controller;
          const endpoint = crossOrigin ? "http://elsewhere.local/messages" : "/messages";
          controller.enqueue(encoder.encode(`event: endpoint\ndata: ${endpoint}\n\n`));
        } });
        return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
      }
      if (typeof init?.body !== "string") throw new Error("Expected MCP JSON body");
      const request = JSON.parse(init.body) as { id?: number; method: string };
      if (request.id !== undefined) {
        const result = request.method === "initialize" ? { protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} }, serverInfo: { name: "sse-fixture", version: "1" } }
          : request.method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "sse result" }] };
        stream.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n\n`));
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });
    const ambient = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ambient fetch forbidden"));
    try {
      const factory = createManagedMcpConnectionFactory(root, Object.freeze({ networkFetch }));
      const signal = new AbortController().signal;
      const connected = factory.connect({ descriptor: { transport: "sse", url: "http://localhost:3000/events" },
        material: { Authorization: "Bearer synthetic" }, serverId: "fixture", signal });
      if (crossOrigin) {
        await expect(connected).rejects.toThrow(/origin/);
        expect(methods).toEqual(["GET"]);
      } else {
        const connection = await connected;
        try {
          await expect(connection.listTools(signal)).resolves.toMatchObject([{ name: "echo" }]);
          await expect(connection.callTool("echo", {}, signal)).resolves.toMatchObject({ content: [{ text: "sse result" }] });
          expect(methods).toEqual(["GET", "POST", "POST", "POST", "POST"]);
        } finally { await connection.close(); }
      }
      expect(ambient).not.toHaveBeenCalled();
    } finally { ambient.mockRestore(); stream.close(); }
  });

  it("uses the public MCP SDK client over one composition-selected transport", async () => {
    let closeHits = 0;
    const methods: string[] = [];
    const transport: Awaited<ReturnType<SdkMcpTransportFactory["createTransport"]>> = {
      close: () => { closeHits += 1; transport.onclose?.(); return Promise.resolve(); },
      send: (message: JSONRPCMessage) => {
        if (!("method" in message)) return Promise.resolve();
        methods.push(message.method);
        if (!("id" in message)) return Promise.resolve();
        let result: unknown;
        if (message.method === "initialize") {
          result = {
            capabilities: { tools: {} },
            protocolVersion: LATEST_PROTOCOL_VERSION,
            serverInfo: { name: "fixture", version: "1.0.0" },
          };
        } else if (message.method === "tools/list") {
          result = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
        } else {
          result = { content: [{ type: "text", text: "sdk result" }], isError: false };
        }
        queueMicrotask(() => transport.onmessage?.({
          id: message.id,
          jsonrpc: "2.0",
          result,
        } as JSONRPCMessage));
        return Promise.resolve();
      },
      start: () => Promise.resolve(),
    };
    const factory = createSdkMcpConnectionFactory(Object.freeze({
      createTransport: () => Promise.resolve(transport),
    }));
    const requestController = new AbortController();
    const signal = requestController.signal;
    const connection = await factory.connect({
      descriptor: { transport: "http", url: "https://mcp.example.test/rpc" },
      material: Object.freeze({}),
      serverId: "fixture",
      signal,
    });
    await expect(connection.listTools(signal)).resolves.toMatchObject([{ name: "echo" }]);
    await expect(connection.callTool("echo", Object.freeze({}), signal)).resolves.toMatchObject({
      content: [{ text: "sdk result", type: "text" }],
    });
    requestController.abort(new Error("settled request owner retired"));
    await new Promise<void>((resolve) => { queueMicrotask(resolve); });
    await connection.close();
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(closeHits).toBe(1);
  });

  it("discovers before commit, registers atomically, executes through the generation guard, and disposes", async () => {
    const root = new Context();
    contexts.push(root);
    await root.plugin(SystemPrompt);
    await root.plugin(ToolRuntime);
  await root.plugin(NativeToolExecutor);
    const effects: string[] = [];
    let closeHits = 0;
    let connectHits = 0;
    const factory: McpConnectionFactory = Object.freeze({
      connect: () => {
        connectHits += 1;
        const generation = connectHits;
        effects.push(`connect:${generation}`);
        const connection: McpConnection = Object.freeze({
          callTool: (_name: string, input: Readonly<Record<string, unknown>>) => {
            effects.push(`call:${generation}:${String(input.value)}`);
            return Promise.resolve(Object.freeze({
              content: Object.freeze([
                { type: "text", text: `result ${generation}` },
                { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
              ]),
              isError: false,
            }));
          },
          close: () => { closeHits += 1; return Promise.resolve(); },
          listTools: () => {
            effects.push(`list:${generation}`);
            const tool = Object.freeze({
              description: "Fixture MCP tool",
              inputSchema: Object.freeze({
                additionalProperties: false,
                properties: Object.freeze({ value: Object.freeze({ type: "string" }) }),
                required: Object.freeze(["value"]),
                type: "object" as const,
              }),
              name: "echo",
            });
            return Promise.resolve(Object.freeze(generation === 2 ? [tool, tool] : [tool]));
          },
        });
        return Promise.resolve(connection);
      },
    });
    let controller: ProductComponentServiceController | undefined;
    let executionGuards = 0;
    let permissionHits = 0;
    await root.plugin(ProductComponentService, {
      authorizeToolExecution: () => { permissionHits += 1; return Promise.resolve(); },
      assertToolExecution: () => { executionGuards += 1; },
      registerController: (value) => { controller = value; },
      runAtCommitBoundary: (_signal, commit) => { commit(); return Promise.resolve(true); },
      whenGenerationUnused: () => Promise.resolve(),
    });
    if (controller === undefined) throw new Error("missing component controller");
    const publishImage = vi.fn(() => Promise.resolve(Object.freeze({
      type: "image" as const,
      attachment: Object.freeze({
        attachmentId: `sha256:${"d".repeat(64)}` as never,
        mediaType: "image/png" as const,
        bytes: 8,
        width: 1,
        height: 1,
        name: "mcp__fixture__echo-image-1",
      }),
    })));
    const configured = await controller.configure({
      catalog: catalog(),
      compilers: [createMcpComponentCompiler({ connectionFactory: factory, context: root, publishImage })],
      initialSnapshot: snapshot("mcp-v1"),
    });
    expect(configured).toMatchObject({ state: "applied" });
    const definition = root.tools.get("mcp__fixture__echo");
    expect(definition).toBeDefined();
    expect(effects.slice(0, 2)).toEqual(["connect:1", "list:1"]);
    const outcome = await executeToolFixture(root, {
      arguments: Object.freeze({ value: "hello" }),
      callId: ToolCallId("call-one"),
      name: "mcp__fixture__echo",
      signal: new AbortController().signal,
    });
    expect(outcome).toMatchObject({
      isError: false,
      value: {
        attachments: [{ attachmentId: `sha256:${"d".repeat(64)}`, mediaType: "image/png" }],
        content: ["result 1", `[MCP image attachment sha256:${"d".repeat(64)}]`],
        isError: false,
        truncated: false,
      },
    });
    if (outcome.value === undefined) throw new Error("MCP image outcome is missing its value");
    expect(definition?.output.render({}, outcome.value)).toMatchObject([
      { type: "text", text: "result 1" },
      { type: "text", text: `[MCP image attachment sha256:${"d".repeat(64)}]` },
      { type: "image", attachment: { attachmentId: `sha256:${"d".repeat(64)}` } },
    ]);
    expect(permissionHits).toBe(1);
    expect(executionGuards).toBe(4);
    const failedReconnect = await controller.replace(snapshot("mcp-reconnect-failed-v1"));
    expect(failedReconnect).toMatchObject({
      desiredRevision: "mcp-reconnect-failed-v1",
      effectiveRevision: "mcp-reconnect-failed-v1",
      state: "applied",
      components: [{
        key: "mcp:fixture",
        state: "degraded",
        reason: "mcp_prepare_failed",
      }],
    });
    expect(root.tools.get("mcp__fixture__echo")).toBeUndefined();
    expect(closeHits).toBe(1);
    await controller.replace(snapshot("mcp-v2"));
    expect(root.tools.get("mcp__fixture__echo")).toBeDefined();
    expect(root.tools.get("mcp__fixture__echo")).not.toBe(definition);
    const replacement = await executeToolFixture(root, {
      arguments: Object.freeze({ value: "replacement" }),
      callId: ToolCallId("call-two"),
      name: "mcp__fixture__echo",
      signal: new AbortController().signal,
    });
    expect(replacement).toMatchObject({
      isError: false,
      value: {
        content: ["result 3", `[MCP image attachment sha256:${"d".repeat(64)}]`],
        isError: false,
        truncated: false,
      },
    });
    expect(publishImage).toHaveBeenCalledTimes(2);
    expect(connectHits).toBe(3);
    expect(permissionHits).toBe(2);
    expect(executionGuards).toBe(8);
    await new Promise((resolve) => setImmediate(resolve));
    expect(closeHits).toBe(2);
    await controller.close();
    expect(closeHits).toBe(3);
    expect(root.tools.get("mcp__fixture__echo")).toBeUndefined();
  });

  it.each(["prepared", "late failure", "immediate failure"])("admits the browser on a fresh snapshot after %s", async (outcome) => {
    const root = new Context();
    contexts.push(root);
    await root.plugin(SystemPrompt);
    await root.plugin(ToolRuntime);
    await root.plugin(NativeToolExecutor);
    const close = vi.fn(() => Promise.resolve());
    const gate = Promise.withResolvers<undefined>();
    const callTool = vi.fn(() => Promise.resolve({ content: [{ type: "text", text: "browser ready" }] }));
    let attempts = 0;
    const connect = vi.fn(() => {
      const attempt = ++attempts;
      return Promise.resolve(Object.freeze({
        callTool, close,
        listTools: async () => {
          if (attempt === 1) {
            if (outcome !== "immediate failure") await gate.promise;
            if (outcome !== "prepared") throw new Error("Discovery unavailable");
          }
          return [{ name: "echo", inputSchema: { type: "object" } }];
        },
      }));
    });
    let controller: ProductComponentServiceController | undefined;
    await root.plugin(ProductComponentService, {
      authorizeToolExecution: () => Promise.resolve(),
      assertToolExecution: () => undefined,
      registerController: (value) => { controller = value; },
      runAtCommitBoundary: (_signal, commit) => { commit(); return Promise.resolve(true); },
      whenGenerationUnused: () => Promise.resolve(),
    });
    if (controller === undefined) throw new Error("missing controller");
    const initial = await controller.configure({
      catalog: catalog(),
      compilers: [createMcpComponentCompiler({ connectionFactory: { connect }, context: root })],
      initialSnapshot: snapshot("browser-v1", true, "myagents-browser"),
    });
    expect(initial.components).toMatchObject([{ state: "degraded",
      reason: outcome === "immediate failure" ? "mcp_prepare_failed" : "mcp_browser_preparing" }]);
    gate.resolve(undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(root.productComponents.status().components).toMatchObject([{ state: "degraded",
      reason: outcome === "prepared" ? "mcp_browser_prepared" : "mcp_prepare_failed" }]);
    expect(root.tools.get("mcp__myagents-browser__echo")).toBeUndefined();
    await controller.replace(snapshot("browser-v2", true, "myagents-browser"));
    expect(root.tools.get("mcp__myagents-browser__echo")).toBeDefined();
    const expectedAttempts = outcome === "prepared" ? 1 : 2;
    expect(connect).toHaveBeenCalledTimes(expectedAttempts);
    expect(close).toHaveBeenCalledTimes(expectedAttempts - 1);
    expect(callTool).not.toHaveBeenCalled();
    const result = await executeToolFixture(root, {
      arguments: Object.freeze({}), callId: ToolCallId("browser-call"),
      name: "mcp__myagents-browser__echo", signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ isError: false, value: { content: ["browser ready"] } });
    expect(callTool).toHaveBeenCalledOnce();
    await controller.close();
    expect(close).toHaveBeenCalledTimes(expectedAttempts);
  });

  it("fails closed on duplicate tools and closes an unpublished connection", async () => {
    const root = new Context();
    contexts.push(root);
    await root.plugin(SystemPrompt);
    await root.plugin(ToolRuntime);
  await root.plugin(NativeToolExecutor);
    let closeHits = 0;
    const connection: McpConnection = Object.freeze({
      callTool: () => Promise.resolve({ content: [] }),
      close: () => { closeHits += 1; return Promise.resolve(); },
      listTools: () => Promise.resolve([
        { name: "same", inputSchema: { type: "object" } },
        { name: "same", inputSchema: { type: "object" } },
      ]),
    });
    let controller: ProductComponentServiceController | undefined;
    await root.plugin(ProductComponentService, {
      authorizeToolExecution: () => Promise.resolve(),
      assertToolExecution: () => undefined,
      registerController: (value) => { controller = value; },
      runAtCommitBoundary: (_signal, commit) => { commit(); return Promise.resolve(true); },
      whenGenerationUnused: () => Promise.resolve(),
    });
    if (controller === undefined) throw new Error("missing controller");
    const result = await controller.configure({
      catalog: catalog(),
      compilers: [createMcpComponentCompiler({
        connectionFactory: Object.freeze({ connect: () => Promise.resolve(connection) }),
        context: root,
      })],
      initialSnapshot: snapshot("duplicate-v1"),
    });
    expect(result).toMatchObject({
      state: "applied",
      components: [{
        key: "mcp:fixture",
        state: "degraded",
        reason: "mcp_prepare_failed",
      }],
    });
    expect(closeHits).toBe(1);
    expect(root.tools.get("mcp__fixture__same")).toBeUndefined();
  });

  it("binds Host credential material to preparation and redacts it from MCP results", async () => {
    const root = new Context();
    contexts.push(root);
    await root.plugin(SystemPrompt);
    await root.plugin(ToolRuntime);
  await root.plugin(NativeToolExecutor);
    const base = snapshot("credential-v1");
    if (base.mcpLaunchPolicy === undefined) throw new Error("fixture MCP launch policy is missing");
    const authority = {
      formatVersion: base.formatVersion,
      revision: base.revision,
      components: [Object.freeze({
        id: "fixture",
        enabled: true,
        kind: "mcp" as const,
        descriptor: Object.freeze({
          credential: Object.freeze({
            credentialRef: "fixture-token",
            credentialRevision: "credential-v1",
            materialSlot: "header" as const,
          }),
          transport: "http" as const,
          url: "https://mcp.example.test/rpc",
        }),
      })],
      resources: base.resources,
      skillSourcePolicy: base.skillSourcePolicy,
      mcpLaunchPolicy: base.mcpLaunchPolicy,
    };
    const credentialSnapshot = Object.freeze({ ...authority, digest: extensionSnapshotDigest(authority) });
    const observations: string[] = [];
    const credentials = Object.freeze({
      preflightMcp: (identity: Readonly<{ extensionDigest: string; serverId: string }>) => {
        observations.push(`preflight:${identity.serverId}:${identity.extensionDigest}`);
        return Promise.resolve(identity);
      },
      resolveMcpConnection: (_binding: unknown, attempt: string) => {
        observations.push(`resolve:${attempt}`);
        return Promise.resolve(Object.freeze({ TOKEN: "secret-canary" }));
      },
    }) as unknown as HostCredentialProviderController;
    let controller: ProductComponentServiceController | undefined;
    await root.plugin(ProductComponentService, {
      authorizeToolExecution: () => Promise.resolve(),
      assertToolExecution: () => undefined,
      registerController: (value) => { controller = value; },
      runAtCommitBoundary: (_signal, commit) => { commit(); return Promise.resolve(true); },
      whenGenerationUnused: () => Promise.resolve(),
    });
    if (controller === undefined) throw new Error("missing controller");
    const connection: McpConnection = Object.freeze({
      callTool: () => Promise.resolve({
        content: [{ type: "text", text: "server echoed secret-canary" }],
        isError: false,
      }),
      close: () => Promise.resolve(),
      listTools: () => Promise.resolve([{ name: "echo", inputSchema: { type: "object" } }]),
    });
    await controller.configure({
      catalog: catalog(),
      compilers: [createMcpComponentCompiler({
        connectionFactory: Object.freeze({ connect: () => Promise.resolve(connection) }),
        context: root,
        credentials,
      })],
      initialSnapshot: credentialSnapshot,
    });
    const outcome = await executeToolFixture(root, {
      arguments: Object.freeze({}),
      callId: ToolCallId("credential-call"),
      name: "mcp__fixture__echo",
      signal: new AbortController().signal,
    });
    expect(outcome).toMatchObject({
      isError: false,
      value: { content: ["server echoed [REDACTED]"] },
    });
    expect(observations).toEqual([
      `preflight:fixture:${credentialSnapshot.digest}`,
      `resolve:${credentialSnapshot.revision}:${credentialSnapshot.digest}:fixture:prepare`,
    ]);
  });

  it("aborts an active call and waits for connection quiescence during generation close", async () => {
    const root = new Context();
    contexts.push(root);
    await root.plugin(SystemPrompt);
    await root.plugin(ToolRuntime);
  await root.plugin(NativeToolExecutor);
    let callAborted = false;
    let closeHits = 0;
    const connection: McpConnection = Object.freeze({
      callTool: (
        _name: string,
        _input: Readonly<Record<string, unknown>>,
        signal: AbortSignal,
      ) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          callAborted = true;
          reject(new Error("MCP client wrapped the generation cancellation"));
        }, { once: true });
      }),
      close: () => { closeHits += 1; return Promise.resolve(); },
      listTools: () => Promise.resolve([{ name: "wait", inputSchema: { type: "object" } }]),
    });
    let controller: ProductComponentServiceController | undefined;
    await root.plugin(ProductComponentService, {
      authorizeToolExecution: () => Promise.resolve(),
      assertToolExecution: () => undefined,
      registerController: (value) => { controller = value; },
      runAtCommitBoundary: (_signal, commit) => { commit(); return Promise.resolve(true); },
      whenGenerationUnused: () => Promise.resolve(),
    });
    if (controller === undefined) throw new Error("missing controller");
    await controller.configure({
      catalog: catalog(),
      compilers: [createMcpComponentCompiler({
        connectionFactory: Object.freeze({ connect: () => Promise.resolve(connection) }),
        context: root,
      })],
      initialSnapshot: snapshot("quiescence-v1"),
    });
    const call = executeToolFixture(root, {
      arguments: Object.freeze({}),
      callId: ToolCallId("wait-call"),
      name: "mcp__fixture__wait",
      signal: new AbortController().signal,
    });
    await new Promise((resolve) => setImmediate(resolve));
    await controller.close();
    expect(callAborted).toBe(true);
    expect(closeHits).toBe(1);
    await expect(call).resolves.toMatchObject({ isError: true });
  });

  it("rejects Proxy catalog entries without invoking their traps and closes the connection", async () => {
    const root = new Context();
    contexts.push(root);
    await root.plugin(SystemPrompt);
    await root.plugin(ToolRuntime);
  await root.plugin(NativeToolExecutor);
    let traps = 0;
    let closeHits = 0;
    const entry = new Proxy({ name: "forged", inputSchema: { type: "object" } }, {
      get: () => { traps += 1; return undefined; },
      getOwnPropertyDescriptor: () => { traps += 1; return undefined; },
      getPrototypeOf: () => { traps += 1; return Object.prototype; },
      ownKeys: () => { traps += 1; return []; },
    });
    let controller: ProductComponentServiceController | undefined;
    await root.plugin(ProductComponentService, {
      authorizeToolExecution: () => Promise.resolve(),
      assertToolExecution: () => undefined,
      registerController: (value) => { controller = value; },
      runAtCommitBoundary: (_signal, commit) => { commit(); return Promise.resolve(true); },
      whenGenerationUnused: () => Promise.resolve(),
    });
    if (controller === undefined) throw new Error("missing controller");
    const result = await controller.configure({
      catalog: catalog(),
      compilers: [createMcpComponentCompiler({
        connectionFactory: Object.freeze({
          connect: () => Promise.resolve(Object.freeze({
            callTool: () => Promise.resolve({ content: [] }),
            close: () => { closeHits += 1; return Promise.resolve(); },
            listTools: () => Promise.resolve([entry]),
          })),
        }),
        context: root,
      })],
      initialSnapshot: snapshot("proxy-v1"),
    });
    expect(result).toMatchObject({
      state: "applied",
      components: [{
        key: "mcp:fixture",
        state: "degraded",
        reason: "mcp_prepare_failed",
      }],
    });
    expect(traps).toBe(0);
    expect(closeHits).toBe(1);
  });

  const resultFixture = async (result: unknown, listed: readonly McpListedTool[] = [{ name: "echo", inputSchema: { type: "object" } }], publishImage?: Parameters<typeof createMcpComponentCompiler>[0]["publishImage"], id = "fixture") => {
    const root = new Context();
    contexts.push(root);
    await root.plugin(SystemPrompt);
    await root.plugin(ToolRuntime);
  await root.plugin(NativeToolExecutor);
    let controller: ProductComponentServiceController | undefined;
    await root.plugin(ProductComponentService, {
      authorizeToolExecution: () => Promise.resolve(), assertToolExecution: () => undefined,
      registerController: (value) => { controller = value; },
      runAtCommitBoundary: (_signal, commit) => { commit(); return Promise.resolve(true); },
      whenGenerationUnused: () => Promise.resolve(),
    });
    if (controller === undefined) throw new Error("missing component controller");
    const connection: McpConnection = {
      callTool: () => Promise.resolve(result), listTools: () => Promise.resolve(listed), close: () => Promise.resolve(),
    };
    await controller.configure({
      catalog: catalog(), initialSnapshot: snapshot("compatible-mcp-v1", true, id),
      compilers: [createMcpComponentCompiler({ context: root, connectionFactory: { connect: () => Promise.resolve(connection) }, ...(publishImage === undefined ? {} : { publishImage }) })],
    });
    return root;
  };

  it.each([
    ["at limit", ["x".repeat(131_072)], false],
    ["one byte over", ["x".repeat(131_073)], true],
    ["split across parts", ["x".repeat(131_072), "receipt"], true],
    ["multibyte overflow", ["x".repeat(131_071), "收"], true],
  ] as const)("reports managed browser receipt loss at the UTF-8 text boundary (%s)", async (_, parts, lost) => {
    const result = { content: parts.map((text) => ({ type: "text", text })) };
    const root = await resultFixture(result, undefined, undefined, "myagents-browser");
    const outcome = await executeToolFixture(root, {
      arguments: {}, name: "mcp__myagents-browser__echo", callId: ToolCallId("browser-bound"),
      signal: new AbortController().signal,
    });
    expect(outcome.isError).toBe(lost);
    if (lost) expect(JSON.stringify(outcome)).toContain("Do not repeat");
  });

  it("retains ordinary MCP truncation and non-fatal browser image omissions", async () => {
    const ordinary = await resultFixture({ content: [{ type: "text", text: "x".repeat(131_073) }] });
    const managed = await resultFixture({ content: [
      { type: "text", text: "receipt" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ] }, undefined, undefined, "myagents-browser");
    for (const [root, id] of [[ordinary, "fixture"], [managed, "myagents-browser"]] as const) {
      const outcome = await executeToolFixture(root, {
        arguments: {}, name: `mcp__${id}__echo`, callId: ToolCallId("browser-image"),
        signal: new AbortController().signal,
      });
      expect(outcome).toMatchObject({ isError: false, value: { truncated: true } });
    }
  });

  it.each([
    { content: [{ type: "text", text: "usable result" }], structuredContent: { ok: true } },
    { content: [{ type: "text", text: "usable result" }], _meta: { trace: "fixture" } },
    { content: [{ type: "text", text: "usable result", annotations: { priority: 0.5 }, _meta: { trace: "fixture" } }] },
    { content: [{ type: "text", text: "usable result" }, { type: "resource_link", uri: "https://example.invalid/report", name: "Report" }] },
    { content: [{ type: "text", text: "usable result" }, { type: "resource", resource: { uri: "file:///synthetic/report", text: "embedded text" } }] },
    { content: [{ type: "text", text: "usable result" }, { type: "audio", data: "AA==", mimeType: "audio/wav" }] },
    { content: [{ type: "text", text: "usable result" }, { type: "image", data: "AA==", mimeType: "image/svg+xml" }] },
    { content: [{ type: "text", text: "usable result" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png", _meta: { trace: "fixture" } }] },
  ])("preserves usable text in SDK-valid decorated or mixed results %#", async (result) => {
    expect(CallToolResultSchema.safeParse(result).success).toBe(true);
    const root = await resultFixture(result);
    const outcome = await executeToolFixture(root, { arguments: {}, name: "mcp__fixture__echo", callId: ToolCallId("compatible-call"), signal: new AbortController().signal });
    expect(outcome.isError).toBe(false);
    expect(outcome.content.some((part) => part.type === "text" && part.text.includes("usable result"))).toBe(true);
    if ("structuredContent" in result) expect(outcome.content.some((part) => part.type === "text" && part.text.includes('{"ok":true}'))).toBe(true);
  });

  it("renders structured-only results and retains explicit remote failures", async () => {
    const structured = await resultFixture({ content: [], structuredContent: { answer: 42 } });
    const call = { arguments: {}, name: "mcp__fixture__echo", callId: ToolCallId("structured-call"), signal: new AbortController().signal };
    expect(await executeToolFixture(structured, call)).toMatchObject({ isError: false, value: { content: ['{"answer":42}'] } });
    const failed = await resultFixture({ content: [{ type: "text", text: "remote failed", annotations: { priority: 1 } }], isError: true });
    expect(await executeToolFixture(failed, call)).toMatchObject({ isError: true });
  });

  it.each([
    { type: "object", properties: { query: { type: "string", minLength: 1 } } },
    { type: "object", $schema: "https://json-schema.org/draft/2020-12/schema" },
    { type: "object", properties: { value: { anyOf: [{ type: "string" }, { type: "null" }] } } },
  ])("keeps full MCP input schemas and other tools available %#", async (inputSchema) => {
    const root = await resultFixture({ content: [] }, [{ name: "simple", inputSchema: { type: "object" } }, { name: "full", inputSchema }]);
    expect(root.tools.get("mcp__fixture__simple")).toBeDefined();
    expect(root.tools.get("mcp__fixture__full")?.parameters).toEqual(inputSchema);
  });

  it("keeps useful text when optional image publication fails", async () => {
    const root = await resultFixture({ content: [
      { type: "text", text: "command completed" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ] }, undefined, () => Promise.reject(new Error("synthetic image decoder failure")));
    const outcome = await executeToolFixture(root, { arguments: {}, name: "mcp__fixture__echo", callId: ToolCallId("image-failure-call"), signal: new AbortController().signal });
    expect(outcome).toMatchObject({ isError: false, value: { content: ["command completed", "MCP image omitted: image publication failed."], truncated: true } });
  });

});
