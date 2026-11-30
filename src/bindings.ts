import {
  FirstSuccessfulStrategy, MultiProvider, OpenFeature, OpenFeatureEventEmitter, ProviderEvents, ProviderStatus,
  type EvaluationContext, type EventHandler, type Provider, type ProviderWrapper,
} from '@openfeature/web-sdk';
import { cachedContextKey } from './context.js';

type Binding = [provider: Provider, context?: EvaluationContext | undefined] | [domain: string, provider: Provider, context?: EvaluationContext | undefined];
type ProviderEvent = Parameters<OpenFeatureEventEmitter['emit']>[0];
type OnBind = (domain: string | undefined, root: Provider) => (context: EvaluationContext | undefined) => void;
const bindings = new WeakMap<Provider, OnBind>();
interface Registration {
  root: Provider;
  domain: string | undefined;
  token: symbol;
  generation: number;
  context?: EvaluationContext | undefined;
  change?: Promise<void>;
  initialization?: Promise<void>;
  firstReady?: () => void;
}
const views = new WeakMap<Provider, Registration>();
const owners = new WeakMap<Provider, number>();
const standalone = new WeakMap<Provider, Provider>();
const eventSource = Symbol('binding');

function membersOf(root: Provider): Provider[] {
  return root instanceof MultiProvider ? [...new Set(root.providerEntries.flatMap(entry => membersOf(entry.provider)))] : [root];
}

export function hasMember(root: Provider, member: Provider): boolean {
  return membersOf(root).includes(member);
}

// Apply each composite's own strategy, including inner primary/backup pairs.
async function runChildren(root: MultiProvider, run: (child: Provider) => Promise<void>): Promise<void> {
  const children = new Set(root.providerEntries.map(entry => entry.provider));
  const results = await Promise.allSettled([...children].map(run));
  const failure = results.find(result => result.status === 'rejected');
  const available = results.some(result => result.status === 'fulfilled');
  if (failure && !(available && root['evaluationStrategy'] instanceof FirstSuccessfulStrategy)) throw failure.reason;
}

// Keep remote evaluation contexts out of public event payloads.
const eventContexts = new WeakMap<object, string>();
export function scopeEvent<T extends object>(details: T, key?: string): T {
  if (key !== undefined) eventContexts.set(details, key);
  return details;
}

// OpenFeature keys initialization, Ready and domain reconciliation by provider identity.
// Each registration owns its own lifecycle while the actual evaluators can be shared.
function bind(root: Provider, domain: string | undefined, members: Provider[]): Provider {
  const owned = new Set([root, ...members]);
  const reused = owners.has(root);
  for (const member of owned) owners.set(member, (owners.get(member) ?? 0) + 1);
  const releases = members.map(member => bindings.get(member)?.(domain, root));
  const events = new OpenFeatureEventEmitter();
  const unsubscribe: Array<() => void> = [];
  const statuses = new Map<Provider, ProviderEvent>();
  const composite = root instanceof MultiProvider;
  const binding: Registration = { root, domain, token: Symbol(), generation: 0 };
  function status(provider: Provider): ProviderEvent {
    if (!(provider instanceof MultiProvider)) return statuses.get(provider) ?? ProviderEvents.Ready;
    let active = provider.providerEntries.map(entry => status(entry.provider));
    if (provider['evaluationStrategy'] instanceof FirstSuccessfulStrategy && active.some(type => type !== ProviderEvents.Error)) {
      active = active.filter(type => type !== ProviderEvents.Error);
    }
    return ([ProviderEvents.Error, ProviderEvents.Stale, ProviderEvents.Reconciling] as const).find(type => active.includes(type)) ?? ProviderEvents.Ready;
  }
  for (const type of [ProviderEvents.Ready, ProviderEvents.Error, ProviderEvents.Stale, ProviderEvents.ConfigurationChanged, ProviderEvents.Reconciling] as const) {
    // The native composite aggregates across all users. Aggregate child transitions
    // after filtering by the context of this registration.
    for (const source of composite ? members : [root]) {
      const forward: EventHandler<typeof type> = details => {
        const key = details && eventContexts.get(details);
        if (key !== undefined && key !== cachedContextKey(binding.context)) return;
        let notification: ProviderEvent = type;
        if (composite && type !== ProviderEvents.ConfigurationChanged) {
          const previous = status(root);
          statuses.set(source, type);
          notification = status(root);
          if (notification === previous) return;
        }
        if (key !== undefined && type === ProviderEvents.Error && (binding.change || (binding.generation === 0 && binding.initialization))) return;
        if (notification === ProviderEvents.Ready) delete binding.firstReady;
        const payload = { ...details, [eventSource]: binding.token };
        events.emit(notification, payload);
      };
      source.events?.addHandler(type, forward);
      unsubscribe.push(() => source.events?.removeHandler(type, forward));
    }
  }
  let closed = false;
  const view: Provider = {
    metadata: root.metadata,
    runsOn: 'client',
    events,
    get hooks() { return root.hooks ?? []; },
    resolveBooleanEvaluation: root.resolveBooleanEvaluation.bind(root),
    resolveStringEvaluation: root.resolveStringEvaluation.bind(root),
    resolveNumberEvaluation: root.resolveNumberEvaluation.bind(root),
    resolveObjectEvaluation: root.resolveObjectEvaluation.bind(root),
    ...(root.track ? { track: root.track.bind(root) } : {}),
    async onContextChange(previous, next) {
      if (cachedContextKey(binding.context) !== cachedContextKey(next)) statuses.clear();
      binding.context = next;
      const change = binding.change = Promise.resolve(root.onContextChange?.(previous, next));
      try { await change; }
      finally { if (binding.change === change) delete binding.change; }
    },
    initialize(context) {
      binding.context = context;
      const generation = binding.generation;
      const current = () => !closed && binding.generation === generation;
      const manageChildren = root instanceof MultiProvider && (reused || root['evaluationStrategy'] instanceof FirstSuccessfulStrategy ||
        root.providerEntries.some(entry => entry.provider instanceof MultiProvider));
      async function initialize(provider: Provider): Promise<void> {
        if (manageChildren && provider instanceof MultiProvider && provider.initialize === MultiProvider.prototype.initialize) {
          await runChildren(provider, initialize);
          return;
        }
        try { await provider.initialize?.(context); }
        catch (error) {
          if (current()) statuses.set(provider, ProviderEvents.Error);
          throw error;
        }
      }
      const operation = initialize(root);
      const ready = binding.initialization = operation.then(() => binding.change).finally(() => { delete binding.initialization; });
      // Core attaches its Ready callback here and looks up the domain's emitters
      // when it runs. A retired registration must only settle its caller's wait.
      return {
        then(onReady: () => void) {
          // A login can finish before cold startup. Either path can deliver the
          // first Ready once the current user's flags are available.
          binding.firstReady = () => { delete binding.firstReady; onReady(); };
          return ready.then(() => { if (current()) binding.firstReady?.(); }, error => { if (current()) throw error; });
        },
      } as Promise<void>;
    },
    async onClose() {
      if (closed) return;
      closed = true;
      if (standalone.get(root) === view) standalone.delete(root);
      for (const remove of unsubscribe) remove();
      for (const release of releases) release?.(binding.context);
      for (const member of owned) {
        const remaining = owners.get(member)! - 1;
        if (remaining) owners.set(member, remaining);
        else owners.delete(member);
      }
      if (owners.has(root)) return;
      if (root instanceof MultiProvider && members.some(isInUse)) {
        const results = await Promise.allSettled(members.filter(member => !isInUse(member)).map(member => member.onClose?.()));
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      } else {
        await root.onClose?.();
      }
    },
  };
  views.set(view, binding);
  return view;
}

function isInUse(member: Provider): boolean {
  return owners.has(member) || OpenFeature['allProviders'].includes(member);
}

export function observeBindings(provider: Provider, onBind: OnBind): void {
  bindings.set(provider, onBind);
}

// Install before the first call can evaluate an inline provider constructor.
function installBindings(): void {
  const set = OpenFeature.setProvider.bind(OpenFeature) as (...args: Binding) => typeof OpenFeature;
  const wait = OpenFeature.setProviderAndWait.bind(OpenFeature) as (...args: Binding) => Promise<void>;
  const get = OpenFeature.getProvider.bind(OpenFeature);
  // Core keeps its first implicit emitter subscribed even after a named binding
  // replaces the default. Deliver tagged provider events only to the current view.
  const emitterFor = OpenFeature['buildAndCacheEventEmitterForClient'].bind(OpenFeature);
  const guarded = new WeakSet<object>();
  OpenFeature['buildAndCacheEventEmitterForClient'] = domain => {
    const emitter = emitterFor(domain);
    if (domain && !guarded.has(emitter)) {
      guarded.add(emitter);
      const emit = emitter.emit.bind(emitter);
      emitter.emit = (type, details) => {
        const origin = (details as { [eventSource]?: symbol } | undefined)?.[eventSource];
        if (!origin || origin === views.get(get(domain))?.token) emit(type, details);
      };
    }
    return emitter;
  };
  OpenFeature.getProvider = (domain?: string) => {
    const current = get(domain);
    return views.get(current)?.root ?? current;
  };

  // Native reconciliation looks up the domain again when a request completes.
  // Only the current registration and its latest user may publish the outcome.
  const reconcile = OpenFeature['runProviderContextChangeHandler'].bind(OpenFeature);
  OpenFeature['runProviderContextChangeHandler'] = async (
    domain: string | undefined, wrapper: ProviderWrapper<Provider, ProviderStatus>,
    previous: EvaluationContext, next: EvaluationContext,
  ) => {
    const view = wrapper.provider;
    const binding = views.get(view);
    if (!binding || standalone.get(binding.root) === view) return reconcile(domain, wrapper, previous, next);
    const generation = ++binding.generation;
    const current = () => generation === binding.generation && view === get(domain);
    const emit = (event: ProviderEvents, message?: string) => {
      const details = { domain, clientName: domain, providerName: view.metadata.name, ...(message !== undefined && { message }) };
      for (const emitter of OpenFeature['getAssociatedEventEmitters'](domain)) emitter.emit(event, details);
      OpenFeature['_apiEmitter'].emit(event, details);
    };
    try {
      const change = view.onContextChange!(previous, next);
      if (current()) { wrapper.status = ProviderStatus.RECONCILING; emit(ProviderEvents.Reconciling); }
      await change;
      if (current()) {
        wrapper.status = ProviderStatus.READY;
        binding.firstReady?.();
        if (current()) emit(ProviderEvents.ContextChanged);
      }
    } catch (error) {
      if (current()) {
        wrapper.status = ProviderStatus.ERROR;
        const message = `Error running ${view.metadata.name}'s context change handler: ${error instanceof Error ? error.message : String(error)}`;
        OpenFeature['_logger'].error(message, error);
        emit(ProviderEvents.Error, message);
      }
    }
  };

  function prepare(args: Binding): Binding {
    const [domain, root, context] = typeof args[0] === 'string'
      ? [args[0], args[1] as Provider, args[2]] as const
      : [undefined, args[0], args[1] as EvaluationContext | undefined] as const;
    const members = membersOf(root);
    // A separately registered closeable child also needs a lease. Core can
    // otherwise close it while a GFeature composite still serves another domain.
    if (!members.some(member => bindings.has(member))) {
      if (root instanceof MultiProvider || !root.onClose || root.runsOn !== 'client') return args;
      let view = standalone.get(root);
      if (!view) {
        view = bind(root, undefined, members);
        // Share one identity and leave the external provider's initialization
        // and context-change semantics to OpenFeature.
        if (root.initialize) view.initialize = root.initialize.bind(root);
        else delete view.initialize;
        if (root.onContextChange) view.onContextChange = root.onContextChange.bind(root);
        else delete view.onContextChange;
        standalone.set(root, view);
      }
      return domain === undefined ? [view, context] : [domain, view, context];
    }
    const current = get(domain);
    const previous = views.get(current);
    const same = previous?.root === root && previous.domain === domain &&
      ![ProviderStatus.ERROR, ProviderStatus.FATAL].includes(OpenFeature['getProviderStatus'](domain)) &&
      (!context || cachedContextKey(context) === cachedContextKey(OpenFeature.getContext(domain)));
    const view = same ? current : bind(root, domain, members);
    return domain === undefined ? [view, context] : [domain, view, context];
  }
  // Upstream reconciles a named context only when it has a named provider.
  // Materialize that binding on demand and keep it following the default.
  function managedDefault(): boolean {
    const bound = views.get(get());
    return !!bound && membersOf(bound.root).some(member => bindings.has(member));
  }
  const domains = new Map<string, 'explicit' | 'inherited' | 'bound'>();
  const setContext = OpenFeature.setContext.bind(OpenFeature);
  OpenFeature.setContext = (domainOrContext: string | EvaluationContext, context?: EvaluationContext) => {
    if (typeof domainOrContext !== 'string') return setContext(domainOrContext);
    const domain = domainOrContext;
    const unbound = get(domain) === get();
    if (unbound && domains.get(domain) !== 'explicit') {
      if (managedDefault()) {
        domains.set(domain, 'bound');
        // Register with the previous context so native reconciliation sees the
        // transition and delivers ContextChanged after the new cache is ready.
        const bound = wait(...prepare([domain, OpenFeature.getProvider()]));
        return Promise.all([bound, setContext(domain, context!)]).then(() => undefined);
      }
      if (!domains.has(domain)) domains.set(domain, 'inherited');
    }
    return setContext(domain, context!);
  };

  function following(args: Binding): Binding[] {
    if (typeof args[0] === 'string') {
      const domain = args[0];
      // An upstream registration of the already-active default is a no-op.
      if (get(domain) !== get() || domains.get(domain) === 'bound') domains.set(domain, 'explicit');
      return [];
    }
    const result: Binding[] = [];
    for (const [domain, binding] of domains) {
      if (binding === 'bound' || (binding === 'inherited' && managedDefault())) {
        domains.set(domain, 'bound');
        result.push(prepare([domain, args[0]]));
      }
    }
    return result;
  }
  const clear = OpenFeature.clearProviders.bind(OpenFeature);
  OpenFeature.clearProviders = () => { domains.clear(); return clear(); };
  function waitForBinding(prepared: Binding): Promise<void> {
    const view = typeof prepared[0] === 'string' ? prepared[1] as Provider : prepared[0];
    const registration = wait(...prepared);
    const binding = views.get(view);
    const pending = binding?.generation ? binding.change : binding?.initialization;
    return pending ? Promise.all([registration, pending]).then(() => undefined) : registration;
  }
  function reconcileInherited(args: Binding): Promise<void>[] {
    if (typeof args[0] === 'string') return [];
    const next = args[1] as EvaluationContext | undefined;
    if (!next) return [];
    const key = cachedContextKey(next);
    const pending: Promise<void>[] = [];
    for (const [domain, wrapper] of OpenFeature['_domainScopedProviders']) {
      const binding = views.get(wrapper.provider);
      if (!binding || standalone.get(binding.root) === wrapper.provider || OpenFeature['_domainScopedContext'].has(domain)) continue;
      if (cachedContextKey(binding.context) !== key) {
        pending.push(OpenFeature['runProviderContextChangeHandler'](domain, wrapper, binding.context ?? {}, next));
      } else if (binding.change) {
        // The existing reconciliation reports failures through the domain's Error event.
        pending.push(binding.change.catch(() => undefined));
      }
    }
    return pending;
  }
  OpenFeature.setProviderAndWait = (...args: Binding) => {
    const ready = waitForBinding(prepare(args));
    const followers = following(args);
    return Promise.all([ready, ...followers.map(waitForBinding), ...reconcileInherited(args)]).then(() => undefined);
  };
  OpenFeature.setProvider = (...args: Binding) => {
    const api = set(...prepare(args));
    for (const binding of following(args)) set(...binding);
    void Promise.all(reconcileInherited(args)).catch(() => undefined);
    return api;
  };
}

export function enableContextFailover(root: MultiProvider): void {
  if (root.onContextChange !== MultiProvider.prototype.onContextChange) return;
  for (const { provider } of root.providerEntries) {
    if (provider instanceof MultiProvider) enableContextFailover(provider);
  }
  // Start every child before yielding so all release the previous user's assignment.
  root.onContextChange = (previous, next) => runChildren(root, async child => child.onContextChange?.(previous, next));
}

installBindings();
