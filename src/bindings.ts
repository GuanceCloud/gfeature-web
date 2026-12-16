import {
  FirstSuccessfulStrategy, MultiProvider, OpenFeature, OpenFeatureEventEmitter, ProviderEvents, ProviderStatus,
  type EvaluationContext, type EventHandler, type Provider, type ProviderWrapper,
} from '@openfeature/web-sdk';
import { cachedContextKey } from './context.js';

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
const nativeViews = new WeakMap<Provider, Provider>();
const nativeRoots = new WeakMap<Provider, Provider>();
const eventSource = Symbol('binding');

function leaves(root: Provider): Provider[] {
  return root instanceof MultiProvider ? root.providerEntries.flatMap(entry => leaves(entry.provider)) : [root];
}

function membersOf(root: Provider): Provider[] {
  return [...new Set(leaves(root))];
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

// One identity per native root, one per domain for GFeature. Count a shared
// leaf only once in each tree, even when it occurs in multiple nested branches.
function retain(root: Provider, members: Provider[]): () => Promise<void> {
  const owned = new Set([root, ...members]);
  for (const member of owned) owners.set(member, (owners.get(member) ?? 0) + 1);
  return async () => {
    for (const member of owned) {
      const remaining = owners.get(member)! - 1;
      if (remaining) owners.set(member, remaining);
      else owners.delete(member);
    }
    if (owners.has(root)) return;
    const unused = members.filter(member => !owners.has(member));
    // Native MultiProvider.onClose walks every branch, including shared leaves.
    if (root instanceof MultiProvider && unused.length !== leaves(root).length) {
      const results = await Promise.allSettled(unused.map(async member => member.onClose?.()));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } else {
      await root.onClose?.();
    }
  };
}

function evaluator(root: Provider): Provider {
  return {
    metadata: root.metadata,
    runsOn: root.runsOn ?? 'client',
    resolveBooleanEvaluation: root.resolveBooleanEvaluation.bind(root),
    resolveStringEvaluation: root.resolveStringEvaluation.bind(root),
    resolveNumberEvaluation: root.resolveNumberEvaluation.bind(root),
    resolveObjectEvaluation: root.resolveObjectEvaluation.bind(root),
    ...(root.track ? { track: root.track.bind(root) } : {}),
  };
}

// Keep the native provider's own receiver, events and initialization semantics.
// A provider may be frozen, or registered before the first GFeature import.
function nativeView(root: Provider, members: Provider[]): Provider {
  const existing = nativeViews.get(root);
  if (existing) return existing;
  const release = retain(root, members);
  const view: Provider = {
    ...evaluator(root),
    get hooks() { return root.hooks ?? []; },
    ...(root.events ? { events: root.events } : {}),
    ...(root.initialize ? { initialize: root.initialize.bind(root) } : {}),
    ...(root.onContextChange ? { onContextChange: root.onContextChange.bind(root) } : {}),
    async onClose() {
      if (nativeViews.get(root) !== view) return;
      nativeViews.delete(root);
      await release();
    },
  };
  nativeViews.set(root, view);
  nativeRoots.set(view, root);
  return view;
}

// Upgrade only overlapping native registrations in place. Re-registering them
// would initialize them again and close the instance we are about to share.
function protectSharedProviders(): void {
  const wrappers = [OpenFeature['_defaultProvider'], ...OpenFeature['_domainScopedProviders'].values()];
  const pending = wrappers.filter(({ provider }) => !views.has(provider) && !nativeRoots.has(provider))
    .map(wrapper => ({ wrapper, members: membersOf(wrapper.provider) }));
  // Adopting a composite may reveal another shared leaf in an earlier domain.
  let changed;
  do {
    changed = false;
    for (const { wrapper, members } of pending) {
      if (nativeRoots.has(wrapper.provider) || !members.some(member => owners.has(member))) continue;
      wrapper.provider = nativeView(wrapper.provider, members);
      changed = true;
    }
  } while (changed);
}

// OpenFeature keys initialization, Ready and domain reconciliation by provider identity.
// Each registration owns its own lifecycle while the actual evaluators can be shared.
function bind(root: Provider, domain: string | undefined, members: Provider[]): Provider {
  const reused = owners.has(root);
  const releaseOwnership = retain(root, members);
  if (members.some(member => !bindings.has(member))) protectSharedProviders();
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
    ...evaluator(root),
    get hooks() { return root.hooks ?? []; },
    events,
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
      views.delete(view);
      for (const remove of unsubscribe) remove();
      for (const release of releases) release?.(binding.context);
      await releaseOwnership();
    },
  };
  views.set(view, binding);
  return view;
}

let registeredProvider: typeof OpenFeature.getProvider | undefined;

// A provider may leave a domain and later return with the same metadata.
export function assignmentOwner(domain: string | undefined, metadata: object): object {
  const binding = registeredProvider?.(domain);
  return binding?.metadata === metadata ? binding : metadata;
}

export function observeBindings(provider: Provider, onBind: OnBind): void {
  bindings.set(provider, onBind);
  if (!registeredProvider) registeredProvider = installBindings();
}

// Both public registration methods call setAwaitableProvider after evaluating
// their arguments. This also covers setProvider(new GFeatureWebProvider(...)).
function installBindings(): typeof OpenFeature.getProvider {
  const set = OpenFeature['setAwaitableProvider'].bind(OpenFeature);
  const get = OpenFeature.getProvider.bind(OpenFeature);
  const guarded = new WeakSet<object>();
  function guardDomain(domain: string): void {
    const emitter = OpenFeature['buildAndCacheEventEmitterForClient'](domain);
    if (guarded.has(emitter)) return;
    guarded.add(emitter);
    const emit = emitter.emit.bind(emitter);
    emitter.emit = (type, details) => {
      const origin = (details as { [eventSource]?: symbol } | undefined)?.[eventSource];
      if (!origin || origin === views.get(get(domain))?.token) emit(type, details);
    };
  }
  OpenFeature.getProvider = (domain?: string) => {
    const current = get(domain);
    return views.get(current)?.root ?? nativeRoots.get(current) ?? current;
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
    if (!binding) return reconcile(domain, wrapper, previous, next);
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

  // Track inherited registrations by wrapper, so clearProviders and explicit
  // replacements naturally retire them with the corresponding OpenFeature entry.
  const inherited = new WeakSet<ProviderWrapper<Provider, ProviderStatus>>();
  function register(domain: string | undefined, root: Provider, follow = false): Promise<void> | void {
    const members = membersOf(root);
    let view = root;
    if (members.some(member => bindings.has(member))) {
      const current = get(domain);
      const previous = views.get(current);
      const same = previous?.root === root && previous.domain === domain &&
        ![ProviderStatus.ERROR, ProviderStatus.FATAL].includes(OpenFeature.getClient(domain).providerStatus) &&
        cachedContextKey(previous.context) === cachedContextKey(OpenFeature.getContext(domain));
      view = same ? current : bind(root, domain, members);
    } else if (members.some(member => owners.has(member))) {
      view = nativeView(root, members);
      protectSharedProviders();
    }
    // Core keeps implicit listeners after a named binding replaces the default.
    if (domain && (views.has(get(domain)) || views.has(view))) guardDomain(domain);
    const registration = set(domain, view);
    if (domain) {
      const wrapper = OpenFeature['_domainScopedProviders'].get(domain);
      if (wrapper) {
        if (follow) inherited.add(wrapper);
        else inherited.delete(wrapper);
      }
    }
    const binding = views.get(view);
    const pending = binding?.generation ? binding.change : binding?.initialization;
    return pending ? Promise.all([registration, pending]).then(() => undefined) : registration;
  }

  const setContext = OpenFeature.setContext.bind(OpenFeature);
  OpenFeature.setContext = (domainOrContext: string | EvaluationContext, context?: EvaluationContext) => {
    if (typeof domainOrContext !== 'string') return setContext(domainOrContext);
    const domain = domainOrContext;
    if (views.has(get()) && !OpenFeature['_domainScopedProviders'].has(domain)) {
      const bound = register(domain, OpenFeature.getProvider(), true);
      return Promise.all([bound, setContext(domain, context!)]).then(() => undefined);
    }
    return setContext(domain, context!);
  };

  OpenFeature['setAwaitableProvider'] = (domainOrProvider, provider) => {
    const domain = typeof domainOrProvider === 'string' ? domainOrProvider : undefined;
    const root = typeof domainOrProvider === 'object' ? domainOrProvider : provider;
    if (!root) return set(domainOrProvider, provider);
    if (domain) return register(domain, root);
    const ready = register(undefined, root);
    const pending: (Promise<void> | void)[] = [ready];
    const next = OpenFeature.getContext();
    const scoped = OpenFeature['_domainScopedProviders'];
    const contexts = OpenFeature['_domainScopedContext'];
    for (const [name, wrapper] of scoped) {
      if (inherited.has(wrapper)) {
        pending.push(register(name, root, true));
        continue;
      }
      const binding = views.get(wrapper.provider);
      if (!binding || contexts.has(name)) continue;
      if (cachedContextKey(binding.context) !== cachedContextKey(next)) {
        pending.push(OpenFeature['runProviderContextChangeHandler'](name, wrapper, binding.context ?? {}, next));
      } else if (binding.change) {
        pending.push(binding.change.catch(() => undefined));
      }
    }
    // Named contexts may already exist before the first provider is created.
    if (views.has(get())) {
      for (const name of contexts.keys()) {
        if (!scoped.has(name)) pending.push(register(name, root, true));
      }
    }
    return pending.length === 1 ? ready : Promise.all(pending).then(() => undefined);
  };
  return get;
}

export function enableContextFailover(root: MultiProvider): void {
  if (root.onContextChange !== MultiProvider.prototype.onContextChange) return;
  for (const { provider } of root.providerEntries) {
    if (provider instanceof MultiProvider) enableContextFailover(provider);
  }
  // Start every child before yielding so all release the previous user's assignment.
  root.onContextChange = (previous, next) => runChildren(root, async child => child.onContextChange?.(previous, next));
}
