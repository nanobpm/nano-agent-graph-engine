// Agent Graph Engine — web explorer. Served by the daemon at "/" and, built a second
// time, as an MCP App (Claude Desktop / Claude Code), where the iframe reaches the
// engine through the server's ui_api tool instead of fetch.
//
// Instances use the nano console's Process Explorer (@nanobpm/process-explorer) over
// the daemon's /api/explorer/* routes. The inbox (user-task forms) and the flow list
// (start an instance) are this app's own.
import { StrictMode, useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { App } from "@modelcontextprotocol/ext-apps";
import {
  Badge,
  BpmnViewer,
  Button,
  Card,
  EmptyState,
  ErrorText,
  Explorer,
  ExplorerDataProvider,
  SectionLabel,
  inputClass,
  type ExplorerDataSource,
} from "@nanobpm/process-explorer";

declare const __APP__: boolean;
let app: App | undefined;

// ---------------- engine access ----------------

async function api(path: string, body?: unknown): Promise<any> {
  if (__APP__) {
    const r: any = await app!.callServerTool({ name: "ui_api", arguments: { path, ...(body === undefined ? {} : { body }) } });
    if (r.isError || r.structuredContent?.error) throw new Error(r.structuredContent?.error ?? r.content?.[0]?.text ?? "error");
    return r.structuredContent?.data;
  }
  const r = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = r.headers.get("content-type") ?? "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error(data?.error ?? r.statusText);
  return data;
}

const enc = encodeURIComponent;

// ---------------- project scope ----------------
// One engine serves every project. The explorer shows one project (the one it was
// opened from: ?project=… in the browser, or the tool result in an MCP App) or all.

let scope = __APP__ ? "" : (new URLSearchParams(location.search).get("project") ?? "");
const scopeListeners = new Set<() => void>();
function setScope(p: string) {
  scope = p;
  if (!__APP__) {
    const u = new URL(location.href);
    if (p) u.searchParams.set("project", p);
    else u.searchParams.delete("project");
    history.replaceState(null, "", u);
  }
  queryClient.invalidateQueries();
  for (const l of scopeListeners) l();
}
function useScope(): string {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    scopeListeners.add(l);
    return () => void scopeListeners.delete(l);
  }, []);
  return scope;
}
const baseName = (p?: string) => String(p ?? "").split("/").filter(Boolean).pop() ?? "";
const tilde = (p?: string) => String(p ?? "").replace(/^\/(Users|home)\/[^/]+/, "~");
/** Work in another project than the one shown is marked with its folder name. */
const inScope = (x: any) => !scope || !x?.project || x.project === scope;

/** Polls the engine and reports when anything moved (the daemon has no push feed). */
function pollChanges(onChange: () => void, everyMs: number): () => void {
  let last = "";
  let stopped = false;
  const tick = async () => {
    try {
      const s = await api("/api/state");
      const sig = `${s.eventCount}:${s.activity?.length}:${s.running?.length}`;
      if (last && sig !== last) onChange();
      last = sig;
    } catch {
      /* the connection dot shows it */
    }
    if (!stopped) setTimeout(tick, everyMs);
  };
  tick();
  return () => {
    stopped = true;
  };
}

const source: ExplorerDataSource = {
  listInstances: (q) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined) qs.set(k, String(v));
    if (scope) qs.set("project", scope);
    return api(`/api/explorer/instances?${qs}`);
  },
  getInstance: (key) => api(`/api/explorer/instances/${enc(key)}`),
  getTrace: async (key) => {
    try {
      return await api(`/api/explorer/instances/${enc(key)}/trace`);
    } catch (e: any) {
      if (/no trace/.test(e?.message)) return undefined;
      throw e;
    }
  },
  // Agent Graph uses the flow id as the definition key (see src/explorer-api.ts).
  getProcessXml: (flowId) => api(`/api/flows/${enc(flowId)}/bpmn`).catch(() => null),
  cancelInstance: (key) => api(`/api/instances/${enc(key)}/cancel`, {}),
  resolveIncident: (_instanceKey, incidentKey) => api(`/api/incidents/${enc(incidentKey)}/resolve`, {}),
  setVariables: (key, req) => api(`/api/instances/${enc(key)}/variables`, req),
  subscribe: (onChange) => pollChanges(onChange, 1500),
  agents: {
    listAgentInstances: (key) => api(`/api/explorer/instances/${enc(key)}/agents`),
    getAgentHistory: (key) => api(`/api/explorer/agents/${enc(key)}/history`),
    // Live tail while a step's agent runs (src/transcript.ts); null when it has none.
    followTranscript: (key, from) => api(`/api/explorer/agents/${enc(key)}/transcript?from=${from}`).catch(() => null),
  },
};

// ---------------- routing ----------------
// Routes: /inbox[/<taskKey>], /flows[/<flowId>], /instances[?instance=<key>&…].
// The pre-React explorer's hashes (task=K, instance=K, flow=ID) still work: the MCP
// tools and the CLI print them.

function normalize(raw: string): string {
  const h = raw.replace(/^#/, "");
  const legacy = h.match(/^(task|instance|flow)=(.+)$/);
  if (legacy) {
    const [, kind, id] = legacy;
    if (kind === "task") return `/inbox/${id}`;
    if (kind === "flow") return `/flows/${id}`;
    return `/instances?instance=${id}`;
  }
  return h.startsWith("/") ? h : "/inbox";
}

let setRouteFromOutside: ((r: string) => void) | undefined;
/** A route the MCP host sent before React mounted. */
let pendingRoute = "";

function useRoute(): [string, (r: string, replace?: boolean) => void] {
  const [route, setRoute] = useState(() => normalize(__APP__ ? pendingRoute : location.hash));
  useEffect(() => {
    setRouteFromOutside = (r) => setRoute(normalize(r));
    if (__APP__) return;
    const on = () => setRoute(normalize(location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const go = useCallback((r: string, replace = false) => {
    setRoute(r);
    if (__APP__) return;
    if (replace) history.replaceState(null, "", `#${r}`);
    else location.hash = r;
  }, []);
  return [route, go];
}

// ---------------- app ----------------

function useEngineState() {
  const sc = useScope();
  return useQuery({ queryKey: ["state", sc], queryFn: () => api(`/api/state${sc ? `?project=${enc(sc)}` : ""}`), refetchInterval: 1500 });
}

function Shell() {
  const [route, go] = useRoute();
  const state = useEngineState();
  const s = state.data;
  const [path, query = ""] = route.split("?");
  const [, section = "inbox", id] = path.split("/").map(decodeURIComponent);
  const sc = useScope();
  const tasks: any[] = (s?.userTasks ?? []).filter(inScope);
  const openIncidents: number = (s?.incidents ?? []).filter(inScope).length;

  useEffect(() => {
    document.title = tasks.length ? `(${tasks.length}) Agent Graph` : "Agent Graph";
  }, [tasks.length]);

  const tab = (name: string, label: ReactNode) => (
    <button
      type="button"
      onClick={() => go(`/${name}`)}
      className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
        section === name ? "bg-accent/15 text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-edge bg-panel px-4 py-2">
        <b className="text-sm">◆ Agent Graph</b>
        <ProjectPicker state={s} value={sc} />
        <nav className="ml-4 flex gap-1">
          {tab(
            "inbox",
            <>
              Inbox {tasks.length > 0 && <Badge tone="accent">{tasks.length}</Badge>}
            </>,
          )}
          {tab("flows", "Flows")}
          {tab(
            "instances",
            <>
              Instances {openIncidents > 0 && <Badge tone="danger">{openIncidents}</Badge>}
            </>,
          )}
        </nav>
        <span
          title={state.isError ? "engine not reachable" : "connected"}
          className={`ml-auto h-2.5 w-2.5 rounded-full ${state.isError ? "bg-danger" : s ? "bg-ok" : "bg-fg-faint"}`}
        />
      </header>
      <main className="min-h-0 flex-1">
        {section === "instances" ? (
          <InstancesView query={query} go={go} />
        ) : section === "flows" ? (
          <FlowsView state={s} flowId={id} go={go} />
        ) : (
          <InboxView state={s} taskKey={id} go={go} />
        )}
      </main>
    </div>
  );
}

/** Which project the explorer shows: one, or all of them. The engine serves every
 *  project; runs started outside a project (Claude Desktop) belong to the library folder. */
function ProjectPicker({ state, value }: { state: any; value: string }) {
  const projects: { path: string; name: string }[] = state?.projects ?? [];
  const home: string | undefined = state?.home;
  const listed = [...projects.map((p) => p.path), ...(home ? [home] : [])];
  const extra = value && !listed.includes(value) ? [{ path: value, name: baseName(value) }] : [];
  const hint = !value
    ? "Showing runs and tasks from every project, and the global flows."
    : value === home
      ? `Runs started outside a project (e.g. in Claude Desktop). They work in ${home}.`
      : `Runs, tasks and flows of the project in ${value}, plus the global flows.`;
  return (
    <label className="flex items-center gap-2 text-xs text-fg-muted" title={hint}>
      Project
      <select
        aria-label="Project"
        value={value}
        onChange={(e) => setScope(e.target.value)}
        className="rounded-md border border-edge bg-panel px-2 py-1 text-xs text-fg"
      >
        <option value="">All projects</option>
        {(projects.length > 0 || extra.length > 0) && (
          <optgroup label="Projects">
            {[...extra, ...projects].map((p) => (
              <option key={p.path} value={p.path}>
                {p.name}
              </option>
            ))}
          </optgroup>
        )}
        {home && (
          <optgroup label="Outside a project">
            <option value={home}>No project (Claude Desktop) · {baseName(home)}</option>
          </optgroup>
        )}
      </select>
    </label>
  );
}

function InstancesView({ query, go }: { query: string; go: (r: string, replace?: boolean) => void }) {
  const searchParams = useMemo(() => new URLSearchParams(query), [query]);
  const setSearchParams = useCallback(
    (update: (prev: URLSearchParams) => URLSearchParams, options?: { replace?: boolean }) => {
      const next = update(new URLSearchParams(query)).toString();
      go(`/instances${next ? `?${next}` : ""}`, options?.replace);
    },
    [query, go],
  );
  return <Explorer searchParams={searchParams} setSearchParams={setSearchParams} />;
}

function Sidebar({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <aside className="w-72 shrink-0 overflow-auto border-r border-edge bg-panel p-3">
      <SectionLabel>{title}</SectionLabel>
      <ul className="flex flex-col gap-1">{children}</ul>
    </aside>
  );
}

function Item({ selected, onClick, title, sub }: { selected: boolean; onClick: () => void; title: ReactNode; sub?: ReactNode }) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className={`w-full rounded-md px-2 py-1.5 text-left transition-colors ${selected ? "bg-accent/15" : "hover:bg-hover"}`}
      >
        <div className="text-sm font-medium text-fg">{title}</div>
        {sub && <div className="truncate text-xs text-fg-muted">{sub}</div>}
      </button>
    </li>
  );
}

// ---------------- inbox ----------------

function InboxView({ state, taskKey, go }: { state: any; taskKey?: string; go: (r: string, replace?: boolean) => void }) {
  const all: any[] = state?.userTasks ?? [];
  const tasks = all.filter(inScope);
  const away = all.length - tasks.length;
  const sessionJobs: any[] = (state?.sessionJobs ?? []).filter((j: any) => j.state === "Created" && inScope(j));
  // A linked task shows even when it belongs to another project.
  const task = all.find((t) => t.key === taskKey) ?? (taskKey ? undefined : tasks[0]);
  return (
    <div className="flex h-full">
      <Sidebar title={`Waiting for you · ${tasks.length}`}>
        {tasks.length === 0 && <li className="px-2 text-xs text-fg-faint">Nothing waiting.</li>}
        {tasks.map((t) => (
          <Item
            key={t.key}
            selected={t.key === task?.key}
            onClick={() => go(`/inbox/${t.key}`)}
            title={t.form?.title ?? t.elementId}
            sub={`${t.flowId} #${t.instanceKey}${t.title ? ` · ${t.title}` : ""}${scope ? "" : ` · ${baseName(t.project)}`}`}
          />
        ))}
        {away > 0 && (
          <li className="px-2 pt-2 text-xs text-fg-muted">
            <button type="button" className="underline" onClick={() => setScope("")}>
              {away} more in other projects
            </button>
          </li>
        )}
      </Sidebar>
      <section className="min-w-0 flex-1 overflow-auto p-6">
        {sessionJobs.length > 0 && (
          <Card className="mb-4 p-3 text-sm">
            🤖 {sessionJobs.length} agent step{sessionJobs.length > 1 ? "s" : ""} ({sessionJobs.map((j) => j.elementId).join(", ")}) waiting for
            Claude — say <b>“continue the flow”</b> in the chat.
          </Card>
        )}
        {task ? (
          <TaskForm key={task.key} task={task} onDone={() => go(`/instances?instance=${task.instanceKey}`)} />
        ) : taskKey ? (
          <EmptyState title={`Task ${taskKey} is no longer open.`} action={<Button onClick={() => go("/inbox")}>Back to the inbox</Button>} />
        ) : (
          <EmptyState title="No tasks are waiting for you." hint="When a flow reaches a human step, its form appears here." />
        )}
      </section>
    </div>
  );
}

/** The fields of a form (task form or start form), as controlled inputs. */
function FormFields({ form, values, setValues }: { form: any; values: Record<string, unknown>; setValues: (v: Record<string, unknown>) => void }) {
  const required = new Set<string>(form.required ?? []);
  const fields = Object.entries<any>(form.fields ?? {});
  return (
    <>
      {fields.map(([name, f]) => (
        <label key={name} className="flex flex-col gap-1 text-sm">
          <span className="font-medium">
            {f.title ?? name}
            {required.has(name) ? " *" : ""}
          </span>
          {f.description && <span className="text-xs text-fg-muted">{f.description}</span>}
          {f.type === "boolean" ? (
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={!!values[name]}
              onChange={(e) => setValues({ ...values, [name]: e.target.checked })}
            />
          ) : f.enum ? (
            <select className={inputClass} value={String(values[name] ?? "")} onChange={(e) => setValues({ ...values, [name]: e.target.value })}>
              {/* A required choice without a default starts on a placeholder: otherwise the
                  browser shows the first option while the value is still empty. */}
              {required.has(name) ? (
                values[name] === undefined || values[name] === "" ? (
                  <option value="" disabled>
                    Choose…
                  </option>
                ) : null
              ) : (
                <option value="" />
              )}
              {f.enum.map((v: string, i: number) => (
                <option key={v} value={v}>
                  {f.enumNames?.[i] ?? v}
                </option>
              ))}
            </select>
          ) : f.type === "number" || f.type === "integer" ? (
            <input
              type="number"
              className={inputClass}
              value={String(values[name] ?? "")}
              onChange={(e) => setValues({ ...values, [name]: e.target.value })}
            />
          ) : f.format === "date-time" || f.format === "date" ? (
            <input
              type={f.format === "date" ? "date" : "datetime-local"}
              className={inputClass}
              value={String(values[name] ?? "")}
              onChange={(e) => setValues({ ...values, [name]: e.target.value })}
            />
          ) : (
            <textarea
              rows={3}
              className={inputClass}
              value={String(values[name] ?? "")}
              onChange={(e) => setValues({ ...values, [name]: e.target.value })}
            />
          )}
        </label>
      ))}
    </>
  );
}

/** Initial values for a form: defaults, else unchecked / empty. */
function formDefaults(form: any): Record<string, unknown> {
  return Object.fromEntries(Object.entries<any>(form.fields ?? {}).map(([name, f]) => [name, f.default ?? (f.type === "boolean" ? false : "")]));
}

function TaskForm({ task, onDone }: { task: any; onDone: () => void }) {
  const form = task.form ?? { fields: { response: { type: "string", title: "Your answer" } } };
  const required = new Set<string>(form.required ?? []);
  const fields = Object.entries<any>(form.fields);
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(fields.map(([name, f]) => [name, f.default ?? (f.type === "boolean" ? false : "")])),
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const vars: Record<string, unknown> = {};
    for (const [name, f] of fields) {
      const v = values[name];
      if (f.type === "boolean") vars[name] = !!v;
      else if (f.type === "number" || f.type === "integer") {
        if (v !== "") vars[name] = Number(v);
      } else if (v !== "" || required.has(name)) vars[name] = v;
    }
    const missing = [...required].find((r) => vars[r] === undefined || vars[r] === "");
    if (missing) return setError(`${form.fields[missing]?.title ?? missing} is required`);
    setBusy(true);
    try {
      await api(`/api/user-tasks/${enc(task.key)}/complete`, { variables: vars });
      await qc.invalidateQueries();
      onDone();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mx-auto max-w-2xl p-6">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div>
          <h1 className="text-lg font-semibold">{form.title ?? task.elementId}</h1>
          <div className="text-xs text-fg-muted">
            {task.flowId} · instance #{task.instanceKey}
            {task.title ? ` · ${task.title}` : ""}
          </div>
        </div>
        {form.description && <pre className="whitespace-pre-wrap rounded-md bg-inset p-3 text-sm">{form.description}</pre>}
        {form.images?.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2" data-testid="form-images">
            {form.images.map((im: { url: string; caption?: string; remote?: boolean }, i: number) => (
              <figure key={i} className="m-0 flex flex-col gap-1">
                <FormImage url={im.url} remote={!!im.remote} alt={im.caption?.trim() || `Image ${i + 1}`} />
                {im.caption && <figcaption className="text-xs text-fg-muted">{im.caption}</figcaption>}
              </figure>
            ))}
          </div>
        )}
        <FormFields form={form} values={values} setValues={setValues} />
        {error && <ErrorText>{error}</ErrorText>}
        <div>
          <Button type="submit" variant="primary" disabled={busy}>
            Complete
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** In the MCP App the view lives in the host's iframe, so the daemon's relative /api/task-image
 *  URLs would resolve against the host: fetch those as data: URLs through the ui_api bridge. */
function imageSrc(url: string): Promise<string> {
  if (!__APP__ || !url.startsWith("/api/task-image?")) return Promise.resolve(url);
  return api(url.replace("/api/task-image?", "/api/task-image-data?")).then((d) => d.dataUrl as string);
}

function FormImage({ url, remote, alt }: { url: string; remote: boolean; alt: string }) {
  const [src, setSrc] = useState<string | undefined>(__APP__ ? undefined : url);
  useEffect(() => {
    let live = true;
    imageSrc(url).then(
      (s) => live && setSrc(s),
      () => live && setSrc(undefined),
    );
    return () => {
      live = false;
    };
  }, [url]);
  // The MCP App's iframe CSP allows no external image origins (they are arbitrary, so none can be
  // declared up front): a remote image is offered as a link there instead of a broken <img>.
  if (__APP__ && remote)
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="rounded-md border border-edge p-3 text-xs"
        // Sandboxed hosts may omit allow-popups: navigate through the host's openLink bridge.
        onClick={(e) => {
          if (!app) return;
          e.preventDefault();
          void app.openLink({ url }).catch(() => undefined);
        }}
      >
        {alt} ↗
      </a>
    );
  if (!src) return <div className="rounded-md border border-edge p-3 text-xs text-fg-muted">{alt}</div>;
  // A data: URL can't be opened as a top-level link, so only real URLs get one.
  const img = <img src={src} alt={alt} className="w-full rounded-md border border-edge" />;
  return src.startsWith("data:") ? img : (
    <a href={src} target="_blank" rel="noreferrer">
      {img}
    </a>
  );
}

// ---------------- flows ----------------

function FlowsView({ state, flowId, go }: { state: any; flowId?: string; go: (r: string, replace?: boolean) => void }) {
  const flows: any[] = state?.flows ?? [];
  const problems: any[] = state?.problems ?? [];
  // Routes name a flow by key (unique across projects); old links by id.
  const flow = flows.find((f) => f.key === flowId) ?? flows.find((f) => f.id === flowId) ?? (flowId ? undefined : flows[0]);
  const xml = useQuery({
    queryKey: ["flow-xml", flow?.key],
    queryFn: () => api(`/api/flows/${enc(flow!.key)}/bpmn`) as Promise<string>,
    enabled: !!flow,
  });
  const active = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const i of state?.instances ?? []) if (i.flowKey === flow?.key && inScope(i) && !i.completed) for (const a of i.activeElements) counts[a] = (counts[a] ?? 0) + 1;
    return counts;
  }, [state, flow?.key]);
  const plan = useAgentPlan(flow, flow ? whereOf(flow, state?.home) : "");
  // One pill per element: an agent step shows its CLI (and model); a step with runs on it, the count.
  const badges = useMemo(() => {
    const agentOf = new Map<string, any>((plan.data?.steps ?? []).map((s: any) => [s.step, s.resolved]));
    const ids = new Set([...Object.keys(active), ...agentOf.keys()]);
    return [...ids].map((elementId) => {
      const n = active[elementId];
      const r = agentOf.get(elementId);
      const who = r ? `🤖 ${runsOn(r)}` : "";
      return {
        elementId,
        label: [who, n ? String(n) : ""].filter(Boolean).join(" · "),
        title: [r ? `Runs on ${runsOn(r)} — ${r.error ?? r.reason}` : "", n ? `${n} active instance${n > 1 ? "s" : ""}` : ""].filter(Boolean).join("; "),
        tone: (n ? "active" : "settled") as "active" | "settled",
      };
    });
  }, [active, plan.data]);

  return (
    <div className="flex h-full">
      <Sidebar title="Flows">
        {segments(state).map(([label, list, empty]) => (
          <li key={label} className="mb-3">
            {segments(state).length > 1 && <div className="px-2 pb-1 text-xs font-medium text-fg-muted">{label}</div>}
            <ul className="flex flex-col gap-1">
              {list.length === 0 && <li className="px-2 text-xs text-fg-faint">{empty}</li>}
              {list.map((f) => (
                <Item key={f.key} selected={f.key === flow?.key} onClick={() => go(`/flows/${f.key}`)} title={f.id} sub={f.description ?? f.file} />
              ))}
            </ul>
          </li>
        ))}
        {problems.length > 0 && (
          <li className="mt-4">
            <SectionLabel>Problems</SectionLabel>
            {problems.flatMap((p) =>
              p.problems.map((q: any, i: number) => (
                <div key={`${p.file}-${i}`} className={`px-2 text-xs ${q.severity === "error" ? "text-danger" : "text-warn"}`}>
                  {p.file}: {q.message}
                </div>
              )),
            )}
          </li>
        )}
      </Sidebar>
      {flow ? (
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="h-1/2 min-h-64 border-b border-edge bg-white">
            <BpmnViewer
              xml={xml.data ?? null}
              activeElementIds={Object.keys(active)}
              badges={badges}
              onBadgeClick={(id) => (active[id] ? go(`/instances?state=Active`) : document.getElementById("agents-panel")?.scrollIntoView({ behavior: "smooth" }))}
            />
          </div>
          <div className="flex-1 overflow-auto p-6">
            <StartForm key={flow.key} flow={flow} home={state?.home} go={go} />
          </div>
        </section>
      ) : (
        <section className="flex-1 p-6">
          <EmptyState title={flowId ? `No flow ${flowId}` : "No flows yet"} hint="Flows in flows/*.flow.ts deploy automatically." />
        </section>
      )}
    </div>
  );
}

/** The flows list in sections: the shown project's own flows/, then the global ones
 *  (~/AgentGraph/flows, offered in every project). With all projects shown: a section
 *  per project. */
function segments(state: any): [string, any[], ReactNode][] {
  const flows: any[] = state?.flows ?? [];
  const global: [string, any[], ReactNode] = [
    "Global flows",
    flows.filter((f) => f.scope === "global"),
    <>
      None in <code>{tilde(state?.globalDir)}/flows</code>.
    </>,
  ];
  const none = (name: string) => (
    <>
      None yet — add <code>flows/&lt;name&gt;.flow.ts</code> in {name}.
    </>
  );
  if (scope && scope === state?.home) return [global];
  if (scope) return [[`Project flows · ${baseName(scope)}`, flows.filter((f) => f.scope !== "global"), none(baseName(scope))], global];
  const byProject = new Map<string, any[]>();
  for (const p of state?.projects ?? []) byProject.set(p.path, []);
  for (const f of flows) if (f.scope !== "global") byProject.set(f.project, [...(byProject.get(f.project) ?? []), f]);
  return [...[...byProject].map(([p, list]) => [baseName(p), list, none(baseName(p))] as [string, any[], ReactNode]), global];
}

function StartForm({ flow, home, go }: { flow: any; home?: string; go: (r: string) => void }) {
  // Project flows run in their project; global ones in the project shown (else the library).
  const where = whereOf(flow, home);
  // A flow with an input gets a form; the engine converts and checks the values.
  const form = flow.startForm;
  const [title, setTitle] = useState("");
  const [values, setValues] = useState<Record<string, unknown>>(() => (form ? formDefaults(form) : {}));
  const [advanced, setAdvanced] = useState(false);
  const [vars, setVars] = useState("{}");
  const [error, setError] = useState("");
  // Who runs the agent steps: changes here apply to this run; "Save" keeps them for every run.
  const [agents, setAgents] = useState<Record<string, { use?: string; model?: string }>>({});
  const plan = useAgentPlan(flow, where);
  async function start(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      let extra: Record<string, unknown>;
      try {
        extra = JSON.parse(vars || "{}");
      } catch {
        return setError("More variables must be a JSON object");
      }
      const fromForm = form ? Object.fromEntries(Object.entries(values).filter(([, v]) => v !== "")) : {};
      const variables = { ...extra, ...fromForm };
      const r = await api("/api/start", { flowId: flow.key, variables, title: title || undefined, project: where || undefined, agents: Object.keys(agents).length ? agents : undefined });
      go(`/instances?instance=${r.instanceKey}`);
    } catch (err: any) {
      setError(err.message);
    }
  }
  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <form onSubmit={start} className="flex flex-col gap-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          {form?.title ?? `Start ${flow.id}`}
          {flow.scope === "global" && (
            <span title={flow.file}>
              <Badge tone="info">global</Badge>
            </span>
          )}
        </h2>
        <p className="-mt-2 text-xs text-fg-muted">
          {form?.title ? `${flow.id} · ` : ""}Runs in <code title={where}>{tilde(where)}</code>
          {flow.scope === "global" && !scope && " — pick a project above to run it there"}
        </p>
        <p className="-mt-2 flex items-center gap-2 text-xs text-fg-muted">
          <span>
            Defined in <code>{tilde(flow.file)}</code>
          </span>
          <button
            type="button"
            className="underline"
            title="Show the flow file in your file manager (rename, move or delete it there; the engine picks up the change)"
            onClick={() => api(`/api/flows/${enc(flow.key)}/reveal`, {}).catch((e) => setError(e.message))}
          >
            Open folder
          </button>
        </p>
        {form?.description && <p className="text-sm">{form.description}</p>}
        {form && <FormFields form={form} values={values} setValues={setValues} />}
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Run title</span>
          <input className={inputClass} placeholder="Optional — shown in the instance list" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <button type="button" className="self-start text-xs text-fg-muted underline" onClick={() => setAdvanced(!advanced)}>
          {advanced ? "Hide" : "Advanced:"} more variables (JSON)
        </button>
        {advanced && (
          <textarea
            className={`${inputClass} font-mono`}
            rows={4}
            value={vars}
            onChange={(e) => setVars(e.target.value)}
            aria-label="Variables (JSON)"
            title={form ? "Extra variables; the form's fields win on a clash" : "Start variables"}
          />
        )}
        {error && <ErrorText>{error}</ErrorText>}
        <div>
          <Button type="submit" variant="primary">
            Start instance
          </Button>
        </div>
      </form>
      <AgentsPanel flow={flow} where={where} agents={agents} setAgents={setAgents} />
      <div>
        <SectionLabel>Steps</SectionLabel>
        <ul className="flex flex-col gap-1 text-sm">
          {flow.tasks.map((t: any) => (
            <li key={t.name}>
              {t.agent ? "🤖" : "⚙️"} {t.name} <span className="text-xs text-fg-muted">{t.jobType}</span>
              {t.agent && plan.data && <span className="text-xs text-fg-muted"> → {runsOn(plan.data.steps.find((s: any) => s.step === t.name)?.resolved)}</span>}
            </li>
          ))}
          {flow.humans.map((h: any) => (
            <li key={h.name}>
              🙋 {h.name} <span className="text-xs text-fg-muted">form {h.form}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** Where a flow runs: project flows in their project; global ones in the project shown (else the library). */
const whereOf = (flow: any, home?: string): string => flow.project ?? (scope || home || "");

/** Who runs each of a flow's agent steps (CLI, model, why) — shared by the diagram, the steps list and the Agents panel. */
function useAgentPlan(flow: any, where: string) {
  return useQuery({
    queryKey: ["agent-plan", flow?.key, where],
    queryFn: () => api(`/api/flows/${enc(flow.key)}/agents${where ? `?project=${enc(where)}` : ""}`),
    enabled: !!flow && (flow.tasks ?? []).some((t: any) => t.agent),
    refetchInterval: 5000,
  });
}
const runsOn = (r: any): string => (r?.error ? "error" : r?.use ? `${r.use}${r.model ? ` · ${r.model}` : ""}` : "chat assistant");

/** A flow's agent steps: which CLI and model run each, and why. Edits apply to the next run
 *  started here; "Save for every run" stores them in ~/.agent-graph/agents.json. */
function AgentsPanel({
  flow,
  where,
  agents,
  setAgents,
}: {
  flow: any;
  where: string;
  agents: Record<string, { use?: string; model?: string }>;
  setAgents: (a: Record<string, { use?: string; model?: string }>) => void;
}) {
  const plan = useAgentPlan(flow, where);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const p = plan.data;
  if (!p?.steps?.length) return null;
  const profiles: any[] = p.profiles ?? [];
  const set = (step: string, k: "use" | "model", v: string) => {
    const next = { ...agents, [step]: { ...agents[step], [k]: v || undefined } };
    if (!next[step].use && !next[step].model) delete next[step];
    setAgents(next);
    setSaved("");
  };
  async function save() {
    setError("");
    try {
      for (const [step, c] of Object.entries(agents))
        await api("/api/agents/assign", { flowId: p.flowId, step: step === "*" ? undefined : step, use: c.use, model: c.model });
      setAgents({});
      setSaved("Saved: every run of this flow uses these.");
      await plan.refetch();
    } catch (e: any) {
      setError(e.message);
    }
  }
  async function reset(step?: string) {
    setError("");
    try {
      await api("/api/agents/assign", { flowId: p.flowId, step, use: null, model: null });
      await plan.refetch();
    } catch (e: any) {
      setError(e.message);
    }
  }
  const picker = (step: string, current: string) => (
    <select className={`${inputClass} py-1`} value={agents[step]?.use ?? ""} onChange={(e) => set(step, "use", e.target.value)} aria-label={`CLI for ${step}`}>
      <option value="">{current}</option>
      {profiles.map((pr) => (
        <option key={pr.name} value={pr.name} disabled={!pr.installed}>
          {pr.name}
          {pr.installed ? "" : " (not installed)"}
        </option>
      ))}
    </select>
  );
  const assignedAny = p.flow.use || p.flow.model || p.steps.some((s: any) => s.assigned.use || s.assigned.model);
  return (
    <div id="agents-panel">
      <SectionLabel>Agents</SectionLabel>
      <p className="mb-2 text-xs text-fg-muted">
        Who runs each agent step. Changes apply to the run you start here; save them to use them for every run of {p.flowId}.
      </p>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-fg-muted">
            <th className="py-1 font-medium">Step</th>
            <th className="font-medium">CLI</th>
            <th className="font-medium">Model</th>
            <th className="font-medium">Why</th>
          </tr>
        </thead>
        <tbody>
          <tr className="border-t border-edge">
            <td className="py-1 pr-2 text-fg-muted">All agent steps</td>
            <td className="pr-2">{picker("*", p.flow.use ? `${p.flow.use} (yours)` : "— as below —")}</td>
            <td className="pr-2">
              <input className={`${inputClass} py-1`} placeholder={p.flow.model ?? "—"} value={agents["*"]?.model ?? ""} onChange={(e) => set("*", "model", e.target.value)} aria-label="Model for all agent steps" />
            </td>
            <td className="text-xs text-fg-muted">{p.flow.use || p.flow.model ? <button type="button" className="underline" onClick={() => reset()}>reset flow</button> : ""}</td>
          </tr>
          {p.steps.map((s: any) => (
            <tr key={s.step} className="border-t border-edge align-top">
              <td className="py-1 pr-2">
                🤖 {s.step}
                <div className="text-xs text-fg-muted">{s.jobType}</div>
              </td>
              <td className="pr-2">{picker(s.step, s.resolved.use ? `${s.resolved.use}` : s.resolved.error ? "error" : "chat assistant")}</td>
              <td className="pr-2">
                <input className={`${inputClass} py-1`} placeholder={s.resolved.model ?? "CLI default"} value={agents[s.step]?.model ?? ""} onChange={(e) => set(s.step, "model", e.target.value)} aria-label={`Model for ${s.step}`} />
              </td>
              <td className="text-xs text-fg-muted">
                {s.resolved.error ? <span className="text-danger">{s.resolved.error}</span> : s.resolved.reason}
                {s.resolved.skipped && <div>flow suggests {s.resolved.skipped}</div>}
                {(s.assigned.use || s.assigned.model) && (
                  <div>
                    <button type="button" className="underline" onClick={() => reset(s.step)}>
                      reset
                    </button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-2 flex items-center gap-3">
        <Button type="button" onClick={save} disabled={!Object.keys(agents).length}>
          Save for every run
        </Button>
        {saved && <span className="text-xs text-fg-muted">{saved}</span>}
        {!saved && assignedAny && !Object.keys(agents).length && <span className="text-xs text-fg-muted">Your saved assignments are in ~/.agent-graph/agents.json.</span>}
      </div>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

// ---------------- boot ----------------

document.documentElement.dataset.appearance = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });

function mount() {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ExplorerDataProvider source={source}>
          <Shell />
        </ExplorerDataProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

if (__APP__) {
  document.documentElement.classList.add("app");
  app = new App({ name: "Agent Graph explorer", version: "0.9.3" }, {}, { autoResize: true });
  app.ontoolresult = (r: any) => {
    const p = r?.structuredContent?.project;
    if (typeof p === "string" && p !== scope) setScope(p);
    const h = r?.structuredContent?.hash;
    if (typeof h !== "string" || !h) return;
    if (setRouteFromOutside) setRouteFromOutside(h);
    else pendingRoute = h;
  };
  app.connect().then(mount);
} else mount();
