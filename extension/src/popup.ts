import { ext } from './browserApi'
import type {
  BackgroundState,
  CaptureConfig,
  CaptureDestination,
  DesignSystemOption,
  ProjectOption,
  WorkspaceOption,
} from './types'

// Popup UI. Reads state from the background worker, lets the user pick a
// workspace + destination (new project against a DS, or an existing project),
// and kicks off a capture. The selection UX happens on the page (content
// script), so the popup closes once capture starts and the user can hover/click.

function $<T extends HTMLElement>(sel: string): T {
  const el = document.querySelector<T>(sel)
  if (!el) throw new Error(`missing element ${sel}`)
  return el
}

function send<T>(msg: unknown): Promise<T> {
  return ext.runtime.sendMessage(msg) as Promise<T>
}

const LAST_CONFIG_KEY = 'sc_last_config'

let workspaces: WorkspaceOption[] = []
let designSystems: DesignSystemOption[] = []
let projects: ProjectOption[] = []
let destination: 'new' | 'existing' = 'new'

const els = {
  loading: $('#loading'),
  signedOut: $('#signedOut'),
  signedIn: $('#signedIn'),
  error: $('#error'),
  signInBtn: $<HTMLButtonElement>('#signInBtn'),
  signOutBtn: $<HTMLButtonElement>('#signOutBtn'),
  accountLabel: $('#accountLabel'),
  workspace: $<HTMLSelectElement>('#workspace'),
  project: $<HTMLSelectElement>('#project'),
  designSystem: $<HTMLSelectElement>('#designSystem'),
  note: $<HTMLInputElement>('#note'),
  startBtn: $<HTMLButtonElement>('#startBtn'),
  existingBlock: $('#existingBlock'),
  newBlock: $('#newBlock'),
  destHint: $('#destHint'),
}

// The destination is a segmented control: the radios are the state, CSS reads
// them via :has(input:checked), so nothing here toggles a "selected" class.
const destRadios = Array.from(
  document.querySelectorAll<HTMLInputElement>('.segmented input[name="dest"]'),
)

function showError(msg: string | null) {
  if (!msg) {
    els.error.classList.add('hidden')
    return
  }
  els.error.textContent = msg
  els.error.classList.remove('hidden')
}

async function init() {
  els.loading.classList.remove('hidden')
  els.signedOut.classList.add('hidden')
  els.signedIn.classList.add('hidden')
  showError(null)

  let state: BackgroundState
  try {
    state = await send<BackgroundState>({ type: 'GET_STATE' })
  } catch (err) {
    els.loading.classList.add('hidden')
    showError(err instanceof Error ? err.message : String(err))
    return
  }
  els.loading.classList.add('hidden')

  if (!state.signedIn) {
    els.signedOut.classList.remove('hidden')
    return
  }
  if (state.error) showError(state.error)

  workspaces = state.workspaces ?? []
  els.accountLabel.textContent = state.email ?? ''
  els.signedIn.classList.remove('hidden')

  els.workspace.innerHTML = ''
  if (workspaces.length === 0) {
    showError('No workspaces found for this account.')
    els.startBtn.disabled = true
    return
  }
  for (const w of workspaces) {
    const opt = document.createElement('option')
    opt.value = w.id
    opt.textContent = w.name
    els.workspace.appendChild(opt)
  }

  // Restore last-used config where it still applies.
  const stored = (await ext.storage.local.get(LAST_CONFIG_KEY))[LAST_CONFIG_KEY] as
    | CaptureConfig
    | undefined
  if (stored && workspaces.some((w) => w.id === stored.workspaceId)) {
    els.workspace.value = stored.workspaceId
    destination = stored.destination.kind === 'existing-project' ? 'existing' : 'new'
    if (stored.note) els.note.value = stored.note
    if (stored.destination.kind === 'new-project') {
      // DS restored after the list loads below
      ;(els.workspace as HTMLSelectElement).dataset.pendingDs = stored.destination.designSystemId
    }
  }

  setDestination(destination)
  await loadWorkspaceData()
}

function setDestination(kind: 'new' | 'existing') {
  destination = kind
  els.newBlock.classList.toggle('hidden', kind !== 'new')
  els.existingBlock.classList.toggle('hidden', kind !== 'existing')
  for (const radio of destRadios) radio.checked = radio.value === kind
  renderDestHint()
}

// The two destinations each carried their own subtitle inside a radio card.
// Collapsed into the segmented control, that copy becomes one line under it, so
// it has to be recomputed whenever either the destination or the project list
// changes.
function renderDestHint() {
  els.destHint.textContent =
    destination === 'new'
      ? 'Mint a fresh project against a design system.'
      : projects.length === 0
        ? 'No projects in this workspace yet — mint a new one.'
        : 'Append a frame to an existing project.'
}

async function loadWorkspaceData() {
  const workspaceId = els.workspace.value
  els.startBtn.disabled = true
  try {
    const [dsRes, projRes] = await Promise.all([
      send<{ adapters: DesignSystemOption[] }>({ type: 'LIST_DESIGN_SYSTEMS', workspaceId }),
      send<{ projects: ProjectOption[] }>({ type: 'LIST_PROJECTS', workspaceId }),
    ])
    designSystems = dsRes.adapters
    projects = projRes.projects
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err))
    return
  }
  renderProjects()
  renderDesignSystems()
  els.startBtn.disabled = false
}

function renderProjects() {
  els.project.innerHTML = ''
  if (projects.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'No projects in this workspace'
    els.project.appendChild(opt)
    renderDestHint()
    return
  }
  renderDestHint()
  for (const p of projects) {
    const opt = document.createElement('option')
    opt.value = p.id
    opt.textContent = `${p.name} (${p.framework})`
    els.project.appendChild(opt)
  }
}

// The design system determines the framework: `traceRuns.create` resolves it
// from the chosen DS and never trusts a client-supplied value. So there is no
// framework to pick. Asking first, then filtering this list by the answer, only
// added a step and could bottom out in "No react design systems" when the
// workspace's systems were all Vue. List them all; the tag is informational.
function renderDesignSystems() {
  els.designSystem.innerHTML = ''
  if (designSystems.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'No design systems in this workspace'
    els.designSystem.appendChild(opt)
    return
  }
  for (const d of designSystems) {
    const opt = document.createElement('option')
    opt.value = d.id
    opt.textContent = `${d.name} (${d.framework})`
    els.designSystem.appendChild(opt)
  }
  const pending = (els.workspace as HTMLSelectElement).dataset.pendingDs
  if (pending && designSystems.some((d) => d.id === pending)) {
    els.designSystem.value = pending
    delete (els.workspace as HTMLSelectElement).dataset.pendingDs
  }
}

function currentDestination(): CaptureDestination | null {
  if (destination === 'existing') {
    const projectId = els.project.value
    return projectId ? { kind: 'existing-project', projectId } : null
  }
  const designSystemId = els.designSystem.value
  return designSystemId ? { kind: 'new-project', designSystemId } : null
}

async function onStart() {
  showError(null)
  const dest = currentDestination()
  if (!dest) {
    showError(destination === 'existing' ? 'Pick a project first.' : 'Pick a design system first.')
    return
  }
  const config: CaptureConfig = {
    workspaceId: els.workspace.value,
    destination: dest,
    note: els.note.value.trim() || undefined,
  }
  els.startBtn.disabled = true
  els.startBtn.textContent = 'Starting…'
  try {
    const res = await send<{ ok: boolean; error?: string }>({ type: 'START_CAPTURE', config })
    if (!res.ok) {
      showError(res.error ?? 'Could not start capture.')
      els.startBtn.disabled = false
      els.startBtn.textContent = 'Start capturing'
      return
    }
    // Capture is now armed on the page, so close the popup and let the user
    // hover.
    window.close()
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err))
    els.startBtn.disabled = false
    els.startBtn.textContent = 'Start capturing'
  }
}

// -- wiring -------------------------------------------------------------------

els.signInBtn.addEventListener('click', async () => {
  els.signInBtn.disabled = true
  els.signInBtn.textContent = 'Waiting for sign-in…'
  showError(null)
  try {
    const res = await send<{ ok: boolean; error?: string }>({ type: 'SIGN_IN' })
    if (!res.ok) showError(res.error ?? 'Sign-in failed.')
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err))
  } finally {
    els.signInBtn.disabled = false
    els.signInBtn.textContent = 'Sign in with Statecraft'
    await init()
  }
})

els.signOutBtn.addEventListener('click', async () => {
  await send({ type: 'SIGN_OUT' })
  await init()
})

els.workspace.addEventListener('change', () => void loadWorkspaceData())
// 'change' rather than 'click' so keyboard arrow-key navigation of the radio
// group moves the destination as well as pointer taps.
for (const radio of destRadios) {
  radio.addEventListener('change', () => setDestination(radio.value === 'new' ? 'new' : 'existing'))
}
els.startBtn.addEventListener('click', () => void onStart())

void init()
