import { describe, it, expect, vi } from 'vitest';
import { parseTicketFormMessage, routeTicketFormAction, type TicketFormActions } from './messages.js';
import { MAX_PASTE_BYTES } from '../../attachments/ingest.js';

describe('parseTicketFormMessage', () => {
  it('accepts a well-formed fetch-source message', () => {
    expect(parseTicketFormMessage({ type: 'fetch-source', ref: 'CU-1' })).toEqual({
      type: 'fetch-source',
      ref: 'CU-1',
    });
  });

  it('accepts search-tickets with a blank query and a null status', () => {
    expect(parseTicketFormMessage({ type: 'search-tickets', query: '', status: null })).toEqual({
      type: 'search-tickets',
      query: '',
      status: null,
    });
    expect(
      parseTicketFormMessage({ type: 'search-tickets', query: 'pay', status: 'to do' }),
    ).toEqual({ type: 'search-tickets', query: 'pay', status: 'to do' });
  });

  it('rejects malformed search-tickets at the trust boundary', () => {
    expect(parseTicketFormMessage({ type: 'search-tickets' })).toBeNull(); // missing query
    expect(parseTicketFormMessage({ type: 'search-tickets', query: 7, status: null })).toBeNull();
    expect(
      parseTicketFormMessage({ type: 'search-tickets', query: 'pay', status: 7 }),
    ).toBeNull(); // status must be a string or null
    // A crafted page must not send an unbounded query to a network call.
    expect(
      parseTicketFormMessage({ type: 'search-tickets', query: 'x'.repeat(201), status: null }),
    ).toBeNull();
    // An absent status is not the same as null — it is rejected.
    expect(parseTicketFormMessage({ type: 'search-tickets', query: 'pay' })).toBeNull();
  });

  it('accepts search-statuses', () => {
    expect(parseTicketFormMessage({ type: 'search-statuses' })).toEqual({ type: 'search-statuses' });
  });

  it('accepts suggest-signals and save-signals with validated fields', () => {
    expect(parseTicketFormMessage({ type: 'suggest-signals', service: 'fe' })).toEqual({
      type: 'suggest-signals',
      service: 'fe',
    });
    expect(
      parseTicketFormMessage({ type: 'save-signals', service: 'be', signals: ['api', 'db'] }),
    ).toEqual({ type: 'save-signals', service: 'be', signals: ['api', 'db'] });
  });

  it('accepts set-repos, set-approach, request-state, and submit', () => {
    expect(parseTicketFormMessage({ type: 'set-repos', repos: ['fe', 'be'] })).toEqual({
      type: 'set-repos',
      repos: ['fe', 'be'],
    });
    expect(parseTicketFormMessage({ type: 'set-approach', id: 'rpi' })).toEqual({
      type: 'set-approach',
      id: 'rpi',
    });
    expect(parseTicketFormMessage({ type: 'analyze', prompt: 'do the thing' })).toEqual({
      type: 'analyze',
      prompt: 'do the thing',
    });
    // empty prompt is allowed (host falls back to the persisted brief)
    expect(parseTicketFormMessage({ type: 'analyze', prompt: '' })).toEqual({
      type: 'analyze',
      prompt: '',
    });
    // a non-string prompt is rejected at the trust boundary
    expect(parseTicketFormMessage({ type: 'analyze' })).toBeNull();
    // no agent rides the analyze message — the analysis runs through the
    // SETTINGS Ticket-analysis assignment, resolved host-side, never through a
    // webview-carried pick. A crafted `agent` value is DROPPED at the boundary
    // (the parser models only what the host will act on), never carried.
    expect(parseTicketFormMessage({ type: 'analyze', prompt: 'go', agent: 'x' })).toEqual({
      type: 'analyze',
      prompt: 'go',
    });
    expect(parseTicketFormMessage({ type: 'analyze', prompt: 'go', agent: 42 })).toEqual({
      type: 'analyze',
      prompt: 'go',
    });
    expect(
      parseTicketFormMessage({ type: 'open-ticket-link', url: 'https://app.clickup.com/t/CU-1' }),
    ).toEqual({ type: 'open-ticket-link', url: 'https://app.clickup.com/t/CU-1' });
    expect(parseTicketFormMessage({ type: 'request-state' })).toEqual({ type: 'request-state' });
    // Cancel: the panel's own close affordance (the webview cannot dispose
    // itself — the host owns the panel).
    expect(parseTicketFormMessage({ type: 'close-form' })).toEqual({ type: 'close-form' });
    // SET-54 (Q13): a dirty close carries the flag through, so the HOST can ask.
    expect(parseTicketFormMessage({ type: 'close-form', dirty: true })).toEqual({
      type: 'close-form',
      dirty: true,
    });
    // Only a literal `true` is a dirty close — anything else reads as clean, so
    // a crafted page cannot claim it and skip the host's question.
    expect(parseTicketFormMessage({ type: 'close-form', dirty: 'yes' })).toEqual({ type: 'close-form' });
    expect(parseTicketFormMessage({ type: 'close-form', dirty: 1 })).toEqual({ type: 'close-form' });
    expect(
      parseTicketFormMessage({ type: 'submit', key: 'P-1', title: 't', description: 'd' }),
    ).toEqual({
      type: 'submit', key: 'P-1', title: 't', description: 'd', repos: [], approach: null, agent: null, model: null, effort: null, agentProvider: null, ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {}, pullBase: true,
    });
    // repos + approach + agent + model + agentProvider carried through when present
    expect(
      parseTicketFormMessage({
        type: 'submit', key: 'P-1', title: 't', description: 'd', repos: ['fe'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', agentProvider: 'codex', ticketType: null, createInProvider: false, keyAutoDerived: false,
      }),
    ).toEqual({
      type: 'submit', key: 'P-1', title: 't', description: 'd', repos: ['fe'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', effort: null, agentProvider: 'codex', ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {}, pullBase: true,
    });
  });

  it('accepts a well-formed save message, mirroring submit validation', () => {
    expect(
      parseTicketFormMessage({ type: 'save', key: 'P-1', title: 't', description: 'd' }),
    ).toEqual({
      type: 'save', key: 'P-1', title: 't', description: 'd', repos: [], approach: null, agent: null, model: null, effort: null, agentProvider: null, ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {},
    });
    expect(
      parseTicketFormMessage({
        type: 'save', key: 'P-1', title: 't', description: 'd', repos: ['fe'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', agentProvider: 'codex', ticketType: null, createInProvider: false, keyAutoDerived: false,
      }),
    ).toEqual({
      type: 'save', key: 'P-1', title: 't', description: 'd', repos: ['fe'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', effort: null, agentProvider: 'codex', ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {},
    });
    expect(parseTicketFormMessage({ type: 'save', title: 't', description: 'd' })).toBeNull(); // missing key
    expect(parseTicketFormMessage({ type: 'save', key: 'P-1', description: 'd' })).toBeNull(); // missing title
    expect(parseTicketFormMessage({ type: 'save', key: 'P-1', title: 't' })).toBeNull(); // missing description
  });

  it('parses set-base-ref', () => {
    expect(parseTicketFormMessage({ type: 'set-base-ref', repo: 'fe', baseRef: 'epic/x' })).toEqual({
      type: 'set-base-ref',
      repo: 'fe',
      baseRef: 'epic/x',
    });
  });

  it('rejects set-base-ref without a repo', () => {
    expect(parseTicketFormMessage({ type: 'set-base-ref', baseRef: 'epic/x' })).toBeNull();
    expect(parseTicketFormMessage({ type: 'set-base-ref', repo: '', baseRef: 'epic/x' })).toBeNull();
  });

  it('treats a blank base ref as clearing the override', () => {
    expect(parseTicketFormMessage({ type: 'set-base-ref', repo: 'fe', baseRef: '  ' })).toEqual({
      type: 'set-base-ref',
      repo: 'fe',
      baseRef: '',
    });
    // absent baseRef degrades the same way as blank, not to a crash
    expect(parseTicketFormMessage({ type: 'set-base-ref', repo: 'fe' })).toEqual({
      type: 'set-base-ref',
      repo: 'fe',
      baseRef: '',
    });
  });

  it('carries baseRefs through submit, keeping only string values', () => {
    const parsed = parseTicketFormMessage({
      type: 'submit',
      key: 'P-1',
      title: 't',
      description: 'd',
      repos: ['fe'],
      baseRefs: { fe: 'epic/x', be: 42, junk: null },
    });
    expect(parsed).toMatchObject({ type: 'submit', baseRefs: { fe: 'epic/x' } });
  });

  it('carries baseRefs through save the same way', () => {
    const parsed = parseTicketFormMessage({
      type: 'save',
      key: 'P-1',
      title: 't',
      description: 'd',
      repos: ['fe'],
      baseRefs: { fe: 'epic/x' },
    });
    expect(parsed).toMatchObject({ type: 'save', baseRefs: { fe: 'epic/x' } });
  });

  // A blank key is valid — manual ticket creation leaves it to be generated
  // at persist time (actions.ts persistDraft). The field must still be
  // PRESENT (a string); only a wholly absent key is rejected (see the
  // "rejects malformed shapes" test below).
  it('accepts an empty key — manual creation generates one at persist time', () => {
    expect(
      parseTicketFormMessage({ type: 'submit', key: '', title: 't', description: 'd' }),
    ).toEqual({
      type: 'submit', key: '', title: 't', description: 'd', repos: [], approach: null, agent: null, model: null, effort: null, agentProvider: null, ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {}, pullBase: true,
    });
    expect(
      parseTicketFormMessage({ type: 'save', key: '', title: 't', description: 'd' }),
    ).toEqual({
      type: 'save', key: '', title: 't', description: 'd', repos: [], approach: null, agent: null, model: null, effort: null, agentProvider: null, ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {},
    });
  });

  // The pull switch (§ scope) rides `submit` only — it decides what the launch
  // branches from, and `save` launches nothing. ON unless the page explicitly
  // said false, so an older webview (or a stripped message) still refreshes.
  it('carries the pull switch on submit, defaulting ON for anything but an explicit false', () => {
    const base = { type: 'submit', key: 'P-1', title: 't', description: 'd' };
    expect(parseTicketFormMessage({ ...base, pullBase: false })).toMatchObject({
      type: 'submit',
      pullBase: false,
    });
    expect(parseTicketFormMessage({ ...base, pullBase: true })).toMatchObject({ pullBase: true });
    expect(parseTicketFormMessage(base)).toMatchObject({ pullBase: true });
    // A non-boolean is not a choice — it must not read as "skip the pull".
    expect(parseTicketFormMessage({ ...base, pullBase: 'no' })).toMatchObject({ pullBase: true });
    // `save` never launches, so it carries no switch at all.
    expect(parseTicketFormMessage({ ...base, type: 'save', pullBase: false })).not.toHaveProperty(
      'pullBase',
    );
  });

  it('carries the create-in-provider checkbox on submit AND save, defaulting OFF (869e9xq5y-fu1)', () => {
    const base = { type: 'submit', key: 'P-1', title: 't', description: 'd' };
    expect(parseTicketFormMessage({ ...base, createInProvider: true })).toMatchObject({
      type: 'submit',
      createInProvider: true,
    });
    // Absent / non-boolean reads as OFF — a stale page must never mint an
    // unrequested remote task.
    expect(parseTicketFormMessage(base)).toMatchObject({ createInProvider: false });
    expect(parseTicketFormMessage({ ...base, createInProvider: 'yes' })).toMatchObject({
      createInProvider: false,
    });
    expect(parseTicketFormMessage({ ...base, type: 'save', createInProvider: true })).toMatchObject({
      type: 'save',
      createInProvider: true,
    });
    expect(parseTicketFormMessage({ ...base, type: 'save' })).toMatchObject({
      type: 'save',
      createInProvider: false,
    });
  });

  it('accepts create-provider-ticket (the edit-mode button)', () => {
    expect(parseTicketFormMessage({ type: 'create-provider-ticket' })).toEqual({
      type: 'create-provider-ticket',
    });
  });

  it('accepts a well-formed set-agent message', () => {
    expect(parseTicketFormMessage({ type: 'set-agent', id: 'reviewer' })).toEqual({
      type: 'set-agent',
      id: 'reviewer',
    });
  });

  it('accepts set-type, including the empty "inherit" choice', () => {
    expect(parseTicketFormMessage({ type: 'set-type', id: 'fix' })).toEqual({
      type: 'set-type',
      id: 'fix',
    });
    expect(parseTicketFormMessage({ type: 'set-type', id: '' })).toEqual({
      type: 'set-type',
      id: '',
    });
    expect(parseTicketFormMessage({ type: 'set-type', id: 7 })).toBeNull();
  });

  it('carries agentBackend on submit/save as any accepted backend or empty; rejects others', () => {
    const base = { key: 'P-1', title: 't', description: 'd' };
    for (const type of ['submit', 'save'] as const) {
      for (const value of ['host', 'sbx', 'docker', 'ssh:devbox', '']) {
        expect(parseTicketFormMessage({ type, ...base, agentBackend: value })).toMatchObject({ agentBackend: value });
      }
      expect(parseTicketFormMessage({ type, ...base, agentBackend: 'ssh:Bad Name' })).toBeNull();
      expect(parseTicketFormMessage({ type, ...base, agentBackend: 'ssh:' })).toBeNull();
      expect(parseTicketFormMessage({ type, ...base, agentBackend: 'foo' })).toBeNull();
      expect(parseTicketFormMessage({ type, ...base, agentBackend: 7 })).toBeNull();
      expect(parseTicketFormMessage({ type, ...base })).not.toHaveProperty('agentBackend');
    }
  });

  it('accepts set-backend as any accepted backend or the empty inherit choice', () => {
    for (const id of ['host', 'sbx', 'docker', 'ssh:devbox', '']) {
      expect(parseTicketFormMessage({ type: 'set-backend', id })).toEqual({ type: 'set-backend', id });
    }
    expect(parseTicketFormMessage({ type: 'set-backend', id: 'ssh:Bad Name' })).toBeNull();
    expect(parseTicketFormMessage({ type: 'set-backend', id: 'ssh:' })).toBeNull();
    expect(parseTicketFormMessage({ type: 'set-backend', id: 'foo' })).toBeNull();
    expect(parseTicketFormMessage({ type: 'set-backend', id: 7 })).toBeNull();
  });

  it('accepts set-model, including the empty "inherit" choice', () => {
    expect(parseTicketFormMessage({ type: 'set-model', id: 'claude-sonnet-5' })).toEqual({
      type: 'set-model',
      id: 'claude-sonnet-5',
    });
    expect(parseTicketFormMessage({ type: 'set-model', id: '' })).toEqual({
      type: 'set-model',
      id: '',
    });
  });

  it('accepts set-provider, including the empty "inherit" choice', () => {
    expect(parseTicketFormMessage({ type: 'set-provider', id: 'codex' })).toEqual({
      type: 'set-provider',
      id: 'codex',
    });
    expect(parseTicketFormMessage({ type: 'set-provider', id: '' })).toEqual({
      type: 'set-provider',
      id: '',
    });
  });

  // The webview is a trust boundary: an unrecognized provider id must never
  // reach resolveAdapter's FACTORIES lookup (a TypeError there would crash
  // the openSession command handler before its own guards run).
  it('rejects a set-provider message with an unrecognized provider id', () => {
    expect(parseTicketFormMessage({ type: 'set-provider', id: 'evil' })).toBeNull();
  });

  it('parses set-preset with a blank id (Inherit)', () => {
    expect(parseTicketFormMessage({ type: 'set-preset', id: '' })).toEqual({
      type: 'set-preset',
      id: '',
    });
    expect(parseTicketFormMessage({ type: 'set-preset', id: 'fast' })).toEqual({
      type: 'set-preset',
      id: 'fast',
    });
  });

  it('refuses set-preset with a non-string id', () => {
    expect(parseTicketFormMessage({ type: 'set-preset', id: 1 })).toBeNull();
    expect(parseTicketFormMessage({ type: 'set-preset' })).toBeNull();
  });

  it('parses agentPreset on submit and save', () => {
    const draft = { key: 'A-1', title: 'T', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null, createInProvider: false, agentPreset: 'fast' };
    expect(parseTicketFormMessage({ type: 'submit', ...draft, pullBase: true })).toMatchObject({ agentPreset: 'fast' });
    expect(parseTicketFormMessage({ type: 'save', ...draft })).toMatchObject({ agentPreset: 'fast' });
  });

  it('degrades an unrecognized agentProvider on submit/save to null rather than rejecting the whole message', () => {
    expect(
      parseTicketFormMessage({
        type: 'submit', key: 'P-1', title: 't', description: 'd', agentProvider: 'evil', ticketType: null,
      }),
    ).toEqual({
      type: 'submit', key: 'P-1', title: 't', description: 'd', repos: [], approach: null, agent: null, model: null, effort: null, agentProvider: null, ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {}, pullBase: true,
    });
    expect(
      parseTicketFormMessage({
        type: 'save', key: 'P-1', title: 't', description: 'd', agentProvider: 'evil', ticketType: null,
      }),
    ).toEqual({
      type: 'save', key: 'P-1', title: 't', description: 'd', repos: [], approach: null, agent: null, model: null, effort: null, agentProvider: null, ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {},
    });
  });

  // open-ticket-link drives vscode.env.openExternal, so the scheme allowlist is
  // the trust boundary — not the non-empty-string check this used to carry. The
  // dashboard guarded this and the ticket form didn't; both now share isHttpUrl.
  it('rejects a non-http(s) open-ticket-link url', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'command:foo', '']) {
      expect(parseTicketFormMessage({ type: 'open-ticket-link', url })).toBeNull();
    }
    expect(parseTicketFormMessage({ type: 'open-ticket-link' })).toBeNull();
    expect(parseTicketFormMessage({ type: 'open-ticket-link', url: 42 })).toBeNull();
  });

  it('parses open-settings with no payload', () => {
    expect(parseTicketFormMessage({ type: 'open-settings' })).toEqual({ type: 'open-settings' });
  });

  it('parses attach-brief-attachment only with a non-negative integer index', () => {
    expect(parseTicketFormMessage({ type: 'attach-brief-attachment', index: 0 }))
      .toEqual({ type: 'attach-brief-attachment', index: 0 });
    for (const index of [-1, 1.5, '1', null, undefined]) {
      expect(parseTicketFormMessage({ type: 'attach-brief-attachment', index })).toBeNull();
    }
  });

  it('records keyAutoDerived (auto-derived key) on submit and save', () => {
    const auto = { key: 'FIX-LOGIN-REDIRECT', title: 'Fix login redirect', description: 'd' };
    const submit = parseTicketFormMessage({ type: 'submit', ...auto, keyAutoDerived: true });
    expect(submit && submit.type === 'submit' && submit.keyAutoDerived).toBe(true);
    const save = parseTicketFormMessage({ type: 'save', ...auto, keyAutoDerived: true });
    expect(save && save.type === 'save' && save.keyAutoDerived).toBe(true);
    // Absent/malformed reads as false — a stale or crafted page must not claim auto-derivation.
    const absent = parseTicketFormMessage({ type: 'submit', ...auto });
    expect(absent && absent.type === 'submit' && absent.keyAutoDerived).toBe(false);
  });

  it('routes keyAutoDerived through to the submit and save actions', () => {
    const seen: string[] = [];
    const actions: TicketFormActions = {
      submit: (i) => { seen.push(`submit:${i.keyAutoDerived}`); },
      save: (i) => { seen.push(`save:${i.keyAutoDerived}`); },
      fetchSource: () => {}, searchTickets: () => {}, searchStatuses: () => {},
      suggestSignals: () => {}, saveSignals: () => {}, setRepos: () => {}, setBaseRef: () => {},
      setApproach: () => {}, setAgent: () => {}, setModel: () => {}, setEffort: () => {},
      setProvider: () => {}, setPreset: () => {}, setType: () => {}, setBackend: () => {}, analyze: () => {}, attachPick: async () => {},
      usageLimitParkPick: () => {}, usageLimitParkRetry: () => {}, usageLimitParkDismiss: () => {}, usageLimitCarryStop: () => {},
      attachBytes: async () => {}, detachAttachment: async () => {}, unstageAttachment: () => {}, openAttachment: async () => {},
      attachBriefAttachment: async () => {}, openSettings: () => {},
      openTicketLink: () => {}, createProviderTicket: () => {}, requestState: () => {},
      retryRelationWriteback: () => {}, openDependency: () => {},
      closeForm: () => {},
    };
    routeTicketFormAction({ type: 'submit', key: 'K', title: 't', description: '', keyAutoDerived: true }, actions);
    routeTicketFormAction({ type: 'save', key: 'K', title: 't', description: '', keyAutoDerived: false }, actions);
    expect(seen).toEqual(['submit:true', 'save:false']);
  });

  // T998: the router once listed the draft fields by hand and dropped intent,
  // codePointers and agentBackend, so an edited Acceptance check never reached
  // the store. Every field the page sends must reach the action.
  it.each(['submit', 'save'] as const)('%s hands every draft field to the action', (type) => {
    const fields = {
      key: 'K-1', title: 'T', description: 'D', repos: ['fe', 'be'], approach: 'rpi',
      agent: 'reviewer', model: 'claude-opus-4-8', effort: 'high', agentProvider: 'codex',
      agentPreset: 'fast', ticketType: 'fix', agentBackend: 'host', createInProvider: true,
      keyAutoDerived: true, baseRefs: { fe: 'epic/x' }, intent: 'NEW CHECK', codePointers: 'a.ts:1',
    };
    const received: Record<string, unknown>[] = [];
    const actions = {
      [type]: (i: Record<string, unknown>) => { received.push(i); },
    } as unknown as TicketFormActions;
    routeTicketFormAction({ type, ...fields, pullBase: true }, actions);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject(fields);
  });

  it('rejects malformed shapes (trust boundary)', () => {
    expect(parseTicketFormMessage(null)).toBeNull();
    expect(parseTicketFormMessage({})).toBeNull();
    expect(parseTicketFormMessage({ type: 'unknown' })).toBeNull();
    expect(parseTicketFormMessage({ type: 'fetch-source' })).toBeNull(); // missing ref
    expect(parseTicketFormMessage({ type: 'save-signals', service: 'be' })).toBeNull(); // missing signals
    expect(
      parseTicketFormMessage({ type: 'save-signals', service: 'be', signals: [1, 2] }),
    ).toBeNull(); // non-string signals
    expect(parseTicketFormMessage({ type: 'set-repos', repos: 'fe' })).toBeNull(); // not an array
    expect(parseTicketFormMessage({ type: 'submit', title: 't' })).toBeNull(); // missing key
    expect(parseTicketFormMessage({ type: 'install-approach', id: 'rpi' })).toBeNull(); // removed message type
  });
});

describe('routeTicketFormAction', () => {
  function spyActions(): TicketFormActions {
    return {
      fetchSource: vi.fn(),
      searchTickets: vi.fn(),
      searchStatuses: vi.fn(),
      suggestSignals: vi.fn(),
      saveSignals: vi.fn(),
      setRepos: vi.fn(),
      setBaseRef: vi.fn(),
      setApproach: vi.fn(),
      setAgent: vi.fn(),
      setModel: vi.fn(),
      setEffort: vi.fn(),
      setType: vi.fn(),
      setBackend: vi.fn(),
      setProvider: vi.fn(),
      setPreset: vi.fn(),
      analyze: vi.fn(),
      usageLimitParkPick: vi.fn(),
      usageLimitParkRetry: vi.fn(),
      usageLimitParkDismiss: vi.fn(),
      usageLimitCarryStop: vi.fn(),
      attachPick: vi.fn(),
      attachBytes: vi.fn(),
      detachAttachment: vi.fn(),
      unstageAttachment: vi.fn(),
      openAttachment: vi.fn(),
      attachBriefAttachment: vi.fn(),
      openSettings: vi.fn(),
      openTicketLink: vi.fn(),
      createProviderTicket: vi.fn(),
      retryRelationWriteback: vi.fn(),
      openDependency: vi.fn(),
      submit: vi.fn(),
      save: vi.fn(),
      requestState: vi.fn(),
      closeForm: vi.fn(),
    };
  }

  it('returns the set-backend promise, so the panel reports its rejection (T1417)', async () => {
    const actions = spyActions();
    const failure = new Error('store write failed');
    vi.mocked(actions.setBackend).mockReturnValue(Promise.reject(failure));
    await expect(routeTicketFormAction({ type: 'set-backend', id: 'sbx' }, actions)).rejects.toBe(failure);
    expect(actions.setBackend).toHaveBeenCalledWith('sbx');
  });

  it('parses and routes the D159 op-park actions, rejecting a bad park id', () => {
    expect(parseTicketFormMessage({ type: 'usage-limit-park-pick', parkId: 7 })).toEqual({
      type: 'usage-limit-park-pick',
      parkId: 7,
    });
    expect(parseTicketFormMessage({ type: 'usage-limit-park-retry', parkId: 7 })).toEqual({
      type: 'usage-limit-park-retry',
      parkId: 7,
    });
    expect(parseTicketFormMessage({ type: 'usage-limit-park-dismiss', parkId: 7 })).toEqual({
      type: 'usage-limit-park-dismiss',
      parkId: 7,
    });
    // A non-positive / non-integer id is not a row the store can hold.
    expect(parseTicketFormMessage({ type: 'usage-limit-park-retry', parkId: 0 })).toBeNull();
    expect(parseTicketFormMessage({ type: 'usage-limit-park-dismiss', parkId: '7' })).toBeNull();

    const actions = spyActions();
    routeTicketFormAction({ type: 'usage-limit-park-pick', parkId: 1 }, actions);
    routeTicketFormAction({ type: 'usage-limit-park-retry', parkId: 2 }, actions);
    routeTicketFormAction({ type: 'usage-limit-park-dismiss', parkId: 3 }, actions);
    expect(actions.usageLimitParkPick).toHaveBeenCalledWith(1);
    expect(actions.usageLimitParkRetry).toHaveBeenCalledWith(2);
    expect(actions.usageLimitParkDismiss).toHaveBeenCalledWith(3);
  });

  it('parses and routes usage-limit-carry-stop with a row id only (T1313)', () => {
    expect(parseTicketFormMessage({ type: 'usage-limit-carry-stop', parkId: 4 })).toEqual({ type: 'usage-limit-carry-stop', parkId: 4 });
    expect(parseTicketFormMessage({ type: 'usage-limit-carry-stop', parkId: -1 })).toBeNull();
    expect(parseTicketFormMessage({ type: 'usage-limit-carry-stop' })).toBeNull();
    const actions = spyActions();
    routeTicketFormAction({ type: 'usage-limit-carry-stop', parkId: 4 }, actions);
    expect(actions.usageLimitCarryStop).toHaveBeenCalledWith(4);
  });

  it('routes each valid message to its action', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'fetch-source', ref: 'CU-1' }, actions);
    routeTicketFormAction({ type: 'search-tickets', query: 'pay', status: 'to do' }, actions);
    routeTicketFormAction({ type: 'search-statuses' }, actions);
    routeTicketFormAction({ type: 'save-signals', service: 'be', signals: ['api'] }, actions);
    routeTicketFormAction(
      { type: 'submit', key: 'P-1', title: 't', description: 'd', repos: ['fe'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', effort: 'high', agentProvider: 'codex' },
      actions,
    );
    routeTicketFormAction({ type: 'analyze', prompt: 'go' }, actions);
    routeTicketFormAction(
      { type: 'analyze', prompt: 'go again', agent: 'description-improver' },
      actions,
    );
    routeTicketFormAction({ type: 'set-agent', id: 'reviewer' }, actions);
    routeTicketFormAction({ type: 'set-model', id: 'claude-sonnet-5' }, actions);
    routeTicketFormAction({ type: 'set-provider', id: 'antigravity' }, actions);
    routeTicketFormAction({ type: 'set-preset', id: 'fast' }, actions);
    routeTicketFormAction({ type: 'set-type', id: 'fix' }, actions);
    routeTicketFormAction({ type: 'open-ticket-link', url: 'https://app.clickup.com/t/CU-1' }, actions);
    routeTicketFormAction({ type: 'create-provider-ticket' }, actions);
    routeTicketFormAction({ type: 'attach-brief-attachment', index: 2 }, actions);
    routeTicketFormAction({ type: 'open-settings' }, actions);
    routeTicketFormAction({ type: 'close-form' }, actions);
    expect(actions.fetchSource).toHaveBeenCalledWith('CU-1');
    expect(actions.searchTickets).toHaveBeenCalledWith('pay', 'to do');
    expect(actions.searchStatuses).toHaveBeenCalled();
    expect(actions.saveSignals).toHaveBeenCalledWith('be', ['api']);
    expect(actions.submit).toHaveBeenCalledWith({
      key: 'P-1', title: 't', description: 'd', repos: ['fe'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', effort: 'high', agentProvider: 'codex', ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {}, pullBase: true,
    });
    expect(actions.analyze).toHaveBeenCalledWith('go', undefined);
    expect(actions.analyze).toHaveBeenCalledWith('go again', undefined);
    expect(actions.setAgent).toHaveBeenCalledWith('reviewer');
    expect(actions.setModel).toHaveBeenCalledWith('claude-sonnet-5');
    expect(actions.setProvider).toHaveBeenCalledWith('antigravity');
    expect(actions.setPreset).toHaveBeenCalledWith('fast');
    expect(actions.setType).toHaveBeenCalledWith('fix');
    expect(actions.openTicketLink).toHaveBeenCalledWith('https://app.clickup.com/t/CU-1');
    expect(actions.createProviderTicket).toHaveBeenCalled();
    expect(actions.attachBriefAttachment).toHaveBeenCalledWith(2, undefined);
    expect(actions.openSettings).toHaveBeenCalledTimes(1);
    expect(actions.closeForm).toHaveBeenCalled();
    // SET-54: the dirty flag reaches the host action; a plain close reads false.
    expect(actions.closeForm).toHaveBeenLastCalledWith(false);
    // set-provider must not also drive setType (a missing `return` in the
    // switch made a provider pick write the provider id as the ticket TYPE).
    expect(actions.setType).toHaveBeenCalledTimes(1);
  });

  it('routes a dirty close-form with dirty=true (SET-54, the host asks)', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'close-form', dirty: true }, actions);
    expect(actions.closeForm).toHaveBeenCalledWith(true);
  });

  it('routes a valid save message to the save action', () => {
    const actions = spyActions();
    routeTicketFormAction(
      { type: 'save', key: 'P-1', title: 't', description: 'd', repos: ['fe'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', effort: 'low', agentProvider: 'codex' },
      actions,
    );
    expect(actions.save).toHaveBeenCalledWith({
      key: 'P-1', title: 't', description: 'd', repos: ['fe'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', effort: 'low', agentProvider: 'codex', ticketType: null, createInProvider: false, keyAutoDerived: false, baseRefs: {},
    });
  });

  it('does not fall through from set-provider into set-type', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'set-provider', id: 'codex' }, actions);
    expect(actions.setProvider).toHaveBeenCalledWith('codex');
    expect(actions.setType).not.toHaveBeenCalled();
  });

  it('ignores install-approach (removed — install now lives in settings)', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'install-approach', id: 'rpi' }, actions);
    expect(actions.analyze).not.toHaveBeenCalled();
  });

  it('ignores malformed messages without throwing', () => {
    const actions = spyActions();
    expect(() => routeTicketFormAction({ type: 'nope' }, actions)).not.toThrow();
    expect(actions.fetchSource).not.toHaveBeenCalled();
  });

  it('does not route a malformed search-tickets', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'search-tickets', query: 7, status: null }, actions);
    routeTicketFormAction({ type: 'search-tickets' }, actions);
    expect(actions.searchTickets).not.toHaveBeenCalled();
  });
});

describe('attachment messages', () => {
  function spyActions(): TicketFormActions {
    return {
      fetchSource: vi.fn(),
      searchTickets: vi.fn(),
      searchStatuses: vi.fn(),
      suggestSignals: vi.fn(),
      saveSignals: vi.fn(),
      setRepos: vi.fn(),
      setBaseRef: vi.fn(),
      setApproach: vi.fn(),
      setAgent: vi.fn(),
      setModel: vi.fn(),
      setEffort: vi.fn(),
      setType: vi.fn(),
      setBackend: vi.fn(),
      setProvider: vi.fn(),
      setPreset: vi.fn(),
      analyze: vi.fn(),
      usageLimitParkPick: vi.fn(),
      usageLimitParkRetry: vi.fn(),
      usageLimitParkDismiss: vi.fn(),
      usageLimitCarryStop: vi.fn(),
      openTicketLink: vi.fn(),
      createProviderTicket: vi.fn(),
      retryRelationWriteback: vi.fn(),
      openDependency: vi.fn(),
      submit: vi.fn(),
      save: vi.fn(),
      requestState: vi.fn(),
      closeForm: vi.fn(),
      attachPick: vi.fn(),
      attachBytes: vi.fn(),
      detachAttachment: vi.fn(),
      unstageAttachment: vi.fn(),
      openAttachment: vi.fn(),
      attachBriefAttachment: vi.fn(),
      openSettings: vi.fn(),
    };
  }

  it('routes attach-pick', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'attach-pick' }, actions);
    expect(actions.attachPick).toHaveBeenCalled();
  });

  it('routes a well-formed attach-bytes', () => {
    const actions = spyActions();
    routeTicketFormAction(
      { type: 'attach-bytes', name: 'shot.png', base64: 'AAAA' }, actions,
    );
    expect(actions.attachBytes).toHaveBeenCalledWith('shot.png', 'AAAA', undefined);
  });

  it('ignores attach-bytes with a non-string name or payload', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'attach-bytes', name: 1, base64: 'AAAA' }, actions);
    routeTicketFormAction({ type: 'attach-bytes', name: 'a.png', base64: null }, actions);
    routeTicketFormAction({ type: 'attach-bytes', name: 'a.png' }, actions);
    expect(actions.attachBytes).not.toHaveBeenCalled();
  });

  it('ignores attach-bytes with an empty name', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'attach-bytes', name: '', base64: 'AAAA' }, actions);
    expect(actions.attachBytes).not.toHaveBeenCalled();
  });

  it('ignores attach-bytes with an empty base64 payload', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'attach-bytes', name: 'a.png', base64: '' }, actions);
    expect(actions.attachBytes).not.toHaveBeenCalled();
  });

  // The webview caps this too. Re-checked here because argv from a webview is
  // never trusted on the grounds that the webview already checked it — the same
  // rule the CLI's stage/phase split exists for.
  it('ignores attach-bytes whose payload exceeds the paste cap', () => {
    const actions = spyActions();
    // 4 base64 chars per 3 bytes, so this decodes to just over the cap.
    const oversize = 'A'.repeat(Math.ceil((MAX_PASTE_BYTES + 1024) / 3) * 4);
    routeTicketFormAction({ type: 'attach-bytes', name: 'a.png', base64: oversize }, actions);
    expect(actions.attachBytes).not.toHaveBeenCalled();
  });

  it('uses decoded size when cap and cap-plus-one have the same encoded length', () => {
    const actions = spyActions();
    const atCap = Buffer.alloc(MAX_PASTE_BYTES).toString('base64');
    const overCap = Buffer.alloc(MAX_PASTE_BYTES + 1).toString('base64');
    expect(atCap).toHaveLength(overCap.length);

    routeTicketFormAction({ type: 'attach-bytes', name: 'edge.png', base64: atCap }, actions);
    routeTicketFormAction({ type: 'attach-bytes', name: 'over.png', base64: overCap }, actions);

    expect(actions.attachBytes).toHaveBeenCalledTimes(1);
    expect(actions.attachBytes).toHaveBeenCalledWith('edge.png', atCap, undefined);
  });

  it('routes detach-attachment and open-attachment with a numeric id', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'detach-attachment', id: 7 }, actions);
    routeTicketFormAction({ type: 'open-attachment', id: 7 }, actions);
    expect(actions.detachAttachment).toHaveBeenCalledWith(7);
    expect(actions.openAttachment).toHaveBeenCalledWith(7);
  });

  it('routes unstage-attachment only for a well-formed stored name', () => {
    const actions = spyActions();
    routeTicketFormAction({ type: 'unstage-attachment', storedName: '0123456789abcdef.html' }, actions);
    expect(actions.unstageAttachment).toHaveBeenCalledWith('0123456789abcdef.html');
    for (const storedName of ['../x', 'a/b.txt', '', 7, null, undefined]) {
      expect(parseTicketFormMessage({ type: 'unstage-attachment', storedName })).toBeNull();
    }
  });

  it('returns each attachment action promise to the panel', () => {
    const actions = spyActions();
    const pick = Promise.resolve();
    const bytes = Promise.resolve();
    const detach = Promise.resolve();
    const open = Promise.resolve();
    actions.attachPick = vi.fn(() => pick);
    actions.attachBytes = vi.fn(() => bytes);
    actions.detachAttachment = vi.fn(() => detach);
    actions.openAttachment = vi.fn(() => open);

    expect(routeTicketFormAction({ type: 'attach-pick' }, actions)).toBe(pick);
    expect(
      routeTicketFormAction(
        { type: 'attach-bytes', name: 'shot.png', base64: 'AAAA' },
        actions,
      ),
    ).toBe(bytes);
    expect(routeTicketFormAction({ type: 'detach-attachment', id: 7 }, actions)).toBe(detach);
    expect(routeTicketFormAction({ type: 'open-attachment', id: 7 }, actions)).toBe(open);
  });

  it('ignores a detach/open whose id is not a positive integer', () => {
    const actions = spyActions();
    for (const id of ['7', 0, -1, 1.5, NaN, null, undefined]) {
      routeTicketFormAction({ type: 'detach-attachment', id }, actions);
      routeTicketFormAction({ type: 'open-attachment', id }, actions);
    }
    expect(actions.detachAttachment).not.toHaveBeenCalled();
    expect(actions.openAttachment).not.toHaveBeenCalled();
  });
});

describe('live form draft on persisting actions', () => {
  it('keeps a well-formed draft and drops a malformed one', () => {
    const draft = { title: 't', description: 'd' };
    expect(parseTicketFormMessage({ type: 'attach-pick', draft })).toEqual({ type: 'attach-pick', draft });
    expect(parseTicketFormMessage({ type: 'attach-pick', draft: { title: 1 } })).toEqual({ type: 'attach-pick', draft: undefined });
    expect(parseTicketFormMessage({ type: 'analyze', prompt: 'p', draft })).toMatchObject({ draft });
  });
});
