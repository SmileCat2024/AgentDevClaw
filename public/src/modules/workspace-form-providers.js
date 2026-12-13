const providers = new Map();

export function registerWorkspaceFormProvider(key, provider) {
  const id = String(key || '').trim();
  if (!id || !provider || typeof provider !== 'object') throw new TypeError('workspace form provider needs a key and provider');
  providers.set(id, provider);
  return () => { if (providers.get(id) === provider) providers.delete(id); };
}

export function getWorkspaceFormProvider(key) {
  return providers.get(String(key || '').trim()) || null;
}

export function getWorkspaceFormProviderState(key) {
  return getWorkspaceFormProvider(key)?.state?.() || null;
}

export function setWorkspaceFormProviderSelection(key, agentId, value) {
  getWorkspaceFormProvider(key)?.setSelection?.(agentId, value);
}

export function getWorkspaceFormProviderSelection(key, agentId) {
  return getWorkspaceFormProvider(key)?.getSelection?.(agentId) || '';
}

export function refreshWorkspaceFormProvider(key) {
  return getWorkspaceFormProvider(key)?.refresh?.() || Promise.resolve();
}

export function decorateWorkspaceSubmitAction(agent, action) {
  let result = action;
  for (const provider of providers.values()) {
    if (typeof provider.decorate === 'function') result = provider.decorate(agent, result) || result;
  }
  return result;
}

export function notifyWorkspaceSessionCreated(agent, action) {
  for (const provider of providers.values()) provider.onCreated?.(agent, action);
}

export function notifyWorkspaceFormEntered(agent, blockId) {
  for (const provider of providers.values()) provider.onFormEntered?.(agent, blockId);
}
