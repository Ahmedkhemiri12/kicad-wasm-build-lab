import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowDownToLine, AudioLines, CircuitBoard, ClipboardList, Cpu, GitCompare, PanelRight,
  ListFilter, LogOut, MessageSquare, Radio, Save, ScanEye, ShieldCheck, X } from 'lucide-react';
import { useShellCrossProbe } from './cross-probe.js';
import './workspace.css';

type Snapshot = { id: string; generation: number; manifestSha256: string;
  manifest: {path: string; sha256: string; bytes: number}[] };
type Project = { id: string; name: string; kicadVersion: string; design_review_status?: 'pending_ee_review' | null };
type Job = { id: string; kind: string; status: string; snapshot_id: string; output_sha256: string;
  findings: number | null; files: {name: string; sha256: string}[] };
type Part = {id: string; name: string; manufacturer: string; mpn: string; supplier: string;
  supplier_sku: string; footprint_ref: string; approval_status: string; hand_solderable: boolean};
type Policy = { allowed_kit_only: boolean; course_kit_tag: string };
type Review = {id: string; snapshot_id: string; target_kind: string; target_ref: string;
  parent_id: string | null; status: 'open' | 'resolved'; created_by: string; body: string};
type Drive = {studentId: string; activeTutorId: string | null; pendingTutorId: string | null; epoch: string};
type Peer = {userId: string; name: string; color: string; presenting: boolean};
type EditorBridge = {peers(): Peer[]; follow(user: string | null): boolean; present(value: boolean): boolean};
type EditorWindow = Window & { __electronicsShell?: EditorBridge;
  Module?: { kicadCollabGetSelection?(): string | Promise<string> } };

const panes = [
  { title: 'Schematic', icon: AudioLines }, { title: 'PCB', icon: CircuitBoard },
  { title: 'BOM & Parts', icon: ClipboardList }, { title: 'Revisions & Diff', icon: GitCompare },
  { title: 'Verify & Export', icon: ShieldCheck },
] as const;
type Pane = typeof panes[number]['title'];
const reviewKinds = ['component_uuid', 'net_name', 'schematic_sheet', 'pcb_layer'];
const jobKinds = [
  { id: 'erc', label: 'Run ERC' }, { id: 'drc', label: 'Run DRC' },
  { id: 'mfg_pack', label: 'Build manufacturing ZIP' }, { id: 'mcad_package', label: 'Build MCAD package' },
];

async function api<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method, credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(String(result.error ?? 'Request failed').replaceAll('_', ' '));
  return result as T;
}

function Brand() {
  return <div className="brand"><div className="brand-mark"><Cpu size={21}/></div><div>Fabric <strong>Electronics</strong></div></div>;
}

function Login({ onLogin }: {onLogin(user: string): void}) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const session = await api<{userId: string}>('/api/v1/shell/session', 'POST', {token});
      setToken('');
      onLogin(session.userId);
    } catch (error) {
      setError(String((error as Error).message));
    } finally { setBusy(false); }
  }
  return <main className="login"><div className="login-card"><Brand/>
    <h1>Sign in to the lab</h1>
    <form onSubmit={submit}><label>Classroom access token<input type="password" value={token}
      onChange={event => setToken(event.target.value)} required autoComplete="off"/></label>
      <button className="primary" disabled={busy}>Sign in</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
  </div></main>;
}

function Workspace({ userId, projectId, onSignOut }: { userId: string; projectId: string; onSignOut(): void }) {
  const [project, setProject] = useState<Project>();
  const [head, setHead] = useState<Snapshot>();
  const [role, setRole] = useState('');
  const [drive, setDrive] = useState<Drive>();
  const [canDrive, setCanDrive] = useState(false);
  const initialTool = new URLSearchParams(location.search).get('tool') === 'pcb' ? 'PCB' : 'Schematic';
  const [pane, setPane] = useState<Pane>(initialTool);
  const [tool, setTool] = useState<'Schematic'|'PCB'>(initialTool);
  const [schematicSheet, setSchematicSheet] = useState('');
  const [drawer, showDrawer] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [peers, setPeers] = useState<Peer[]>([]);
  const [presenting, setPresenting] = useState(false);
  const [following, setFollowing] = useState<string>();
  const [review, setReview] = useState<Review[]>([]);
  const [reviewFilter, setReviewFilter] = useState('');
  const [anchorKind, setAnchorKind] = useState('component_uuid');
  const [anchorRef, setAnchorRef] = useState('');
  const [comment, setComment] = useState('');
  const [replyTo, setReplyTo] = useState<string>();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [parts, setParts] = useState<Part[]>([]);
  const [partSearch, setPartSearch] = useState('');
  const [handSolderable, setHandSolderable] = useState(false);
  const [policy, setPolicy] = useState<Policy>();
  const [revisions, setRevisions] = useState<Snapshot[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [diffLayer, setDiffLayer] = useState<'pcb'|'schematic'>('pcb');
  const [diff, setDiff] = useState<{id: string; delta: Record<string, unknown> }>();
  const frame = useRef<HTMLIFrameElement>(null);
  const apiProject = '/api/v1/electronics_projects/' + projectId;
  const classPath = apiProject + '/classroom';
  const reviewPath = '/api/v1/projects/' + projectId + '/annotations';
  const jobPath = '/api/v1/projects/' + projectId + '/jobs';
  const revisionsPath = '/api/v1/projects/' + projectId + '/revisions';
  const policyPath = '/api/v1/projects/' + projectId + '/kit-policy';

  const refresh = useCallback(async () => {
    const [current, driveState, threads, checks, versions] = await Promise.all([
      api<{project: Project; role: string; head: Snapshot}>(apiProject),
      api<{drive: Drive; canDrive: boolean}>(classPath),
      api<{annotations: Review[]}>(reviewPath),
      api<{jobs: Job[]}>(jobPath),
      api<{snapshots: Snapshot[]}>(revisionsPath),
    ]);
    setProject(current.project); setRole(current.role); setHead(current.head);
    setDrive(driveState.drive); setCanDrive(driveState.canDrive);
    setReview(threads.annotations); setJobs(checks.jobs); setRevisions(versions.snapshots);
    setTo(previous => previous || current.head.id);
    setFrom(previous => previous || versions.snapshots[1]?.id || '');
  }, [apiProject, classPath, reviewPath, jobPath, revisionsPath]);

  useEffect(() => {
    let running = false;
    let active = true;
    const poll = () => {
      if (running) return;
      running = true;
      void refresh().catch(error => { if (active) setError(error.message); }).finally(() => { running = false; });
    };
    poll();
    const timer = setInterval(poll, 800);
    return () => { active = false; clearInterval(timer); };
  }, [refresh]);

  useEffect(() => {
    const timer = setInterval(() => {
      const editor = frame.current?.contentWindow as EditorWindow | null;
      const next = editor?.__electronicsShell?.peers() ?? [];
      setPeers(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    }, 350);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (pane !== 'BOM & Parts') return;
    let active = true;
    const params = new URLSearchParams({ q: partSearch, course_kit_tag: 'hsd-et-lab-v1' });
    if (handSolderable) params.set('hand_solderable', 'true');
    void Promise.all([api<{parts:Part[]}>('/api/v1/parts?' + params), api<Policy>(policyPath)])
      .then(([catalog, kit]) => { if (active) { setParts(catalog.parts); setPolicy(kit); } })
      .catch(error => { if (active) setError(error.message); });
    return () => { active = false; };
  }, [pane, partSearch, handSolderable, policyPath]);

  function select(next: Pane) {
    setPane(next);
    if ((next === 'Schematic' || next === 'PCB') && next !== tool) {
      setTool(next); setPresenting(false); setFollowing(undefined); setPeers([]);
    }
  }

  async function act(label: string, operation: () => Promise<void>) {
    setError(''); setNotice(''); setBusy(label);
    try { await operation(); } catch (error) { setError(String((error as Error).message)); }
    finally { setBusy(''); }
  }

  function changeDrive(action: 'request'|'grant'|'revoke') {
    if (!drive) return;
    void act(action, async () => {
      await api(classPath + '/' + action, 'POST', action === 'request' ? {} :
        {tutorId: drive.activeTutorId ?? drive.pendingTutorId, epoch: drive.epoch});
      await refresh();
    });
  }

  function save() {
    if (!head) return;
    void act('save', async () => {
      const { snapshot } = await api<{snapshot: Snapshot}>(classPath + '/checkpoint', 'POST', {parentId: head.id});
      await refresh();
      setFrom(head.id); setTo(snapshot.id);
      setNotice(revision(snapshot.generation) + ' saved');
    });
  }

  function setFollow(peer?: Peer) {
    const editor = frame.current?.contentWindow as EditorWindow | null;
    if (editor?.__electronicsShell?.follow(peer?.userId ?? null)) setFollowing(peer?.userId);
  }

  function togglePresent() {
    const editor = frame.current?.contentWindow as EditorWindow | null;
    if (editor?.__electronicsShell?.present(!presenting)) setPresenting(!presenting);
  }

  async function pickSelected() {
    const editor = frame.current?.contentWindow as EditorWindow | null;
    const selected = await editor?.Module?.kicadCollabGetSelection?.();
    if (!selected) return;
    const ids = JSON.parse(selected) as string[];
    if (ids.length !== 1) { setError('Select one component in the editor'); return; }
    setAnchorKind('component_uuid');
    setAnchorRef(ids[0]);
  }

  function postReview(event: FormEvent) {
    event.preventDefault();
    if (!head) return;
    void act('review', async () => {
      await api(reviewPath, 'POST', replyTo ? {parent_id: replyTo, body: comment} :
        {snapshot_id: head.id, target_kind: anchorKind, target_ref: anchorRef.trim(), body: comment});
      setAnchorRef(''); setComment(''); setReplyTo(undefined);
      await refresh();
      setNotice('Review annotation saved');
    });
  }

  function runCheck(kind: string) {
    if (!head) return;
    void act(kind, async () => {
      const {job} = await api<{job: {jobId: string}}>(jobPath, 'POST', kind === 'visual_diff'
        ? {kind, snapshot_id: from, snapshot_b_id: to} : {kind, snapshot_id: head.id});
      if (kind === 'visual_diff') {
        const delta = await api<Record<string, unknown>>(jobPath + '/' + job.jobId + '/files/visual-diff.json');
        setDiff({id: job.jobId, delta});
      }
      await refresh();
      setNotice(kind === 'visual_diff' ? 'Visual diff ready' : 'Verification output ready');
    });
  }

  const board = head?.manifest.find(file => file.path.endsWith('.kicad_pcb'));
  const sheets = head?.manifest.filter(file => file.path.endsWith('.kicad_sch')) ?? [];
  const mainSheet = sheets.find(file => file.path === board?.path.replace(/\.kicad_pcb$/, '.kicad_sch')) ?? sheets[0];
  const selectedSheet = sheets.find(file => file.path === schematicSheet) ?? mainSheet;
  const file = tool === 'PCB' ? board : selectedSheet;
  const editorUrl = file ? '/default/projects/' + projectId + '/' + file.path.split('/').map(encodeURIComponent).join('/') + '?theme=dark' : '';
  function revision(generation: number) {
    if (project?.design_review_status === 'pending_ee_review') return 'Revision ' + generation;
    return generation === 1 ? 'Initial import' : 'Revision ' + (generation - 1);
  }
  const shown = review.filter(row => !row.parent_id && (!reviewFilter || row.target_ref.toLowerCase().includes(reviewFilter.toLowerCase())));
  const latestForRevision = (kind: string) => jobs.find(job =>
    job.snapshot_id === head?.id && job.kind === kind && job.status === 'succeeded');
  const download = (job: Job, file: string) => jobPath + '/' + job.id + '/files/' + file;
  const mfg = latestForRevision('mfg_pack'), mcad = latestForRevision('mcad_package');
  const presentPeer = peers.find(peer => peer.presenting) ?? peers[0];
  const probeInstance = useShellCrossProbe(frame, { projectId, userId, tool, editorUrl, canDrive, select,
    hasCounterpart: Boolean(head?.manifest.some(entry => entry.path.endsWith(tool === 'PCB' ? '.kicad_sch' : '.kicad_pcb'))),
  });

  useEffect(() => {
    if (frame.current) frame.current.inert = !canDrive;
  }, [canDrive, editorUrl]);

  useEffect(() => {
    setPresenting(false);
    setFollowing(undefined);
  }, [canDrive]);

  return <div className="workspace">
    <header className="top">
      <Brand/>
      <div className="project"><strong>{project?.name ?? 'Loading project'}</strong>
        <span>{head ? revision(head.generation) : 'Project'} · {project?.kicadVersion ?? 'KiCad'}
          {project?.design_review_status === 'pending_ee_review' && ' · Pending EE review'}</span></div>
      <div className="classroom">
        <div className="avatars" aria-label="Live collaborators">
          <span className="avatar self" title={userId}>{userId.slice(0, 1).toUpperCase()}</span>
          {peers.map(p => <span className="avatar" key={p.userId} style={{borderColor:p.color}} title={p.name}>
            {p.name.slice(0,1).toUpperCase()}</span>)}
        </div>
        <button data-testid="follow-viewport" title="Follow collaborator viewport" onClick={() => setFollow(following ? undefined : presentPeer)}
          disabled={!presentPeer && !following} aria-pressed={!!following}><ScanEye size={16}/> {following ? 'Stop following' : 'Follow'}</button>
        <button data-testid="present-viewport" onClick={togglePresent} aria-pressed={presenting}><Radio size={16}/> {presenting ? 'Presenting' : 'Present'}</button>
      </div>
      <div className="actions">
        <span className={'drive-state' + (canDrive ? ' active' : '')} data-testid="drive-state">
          {drive?.activeTutorId ? 'Tutor drive' : 'Student drive'}</span>
        {role === 'tutor' && drive && <button onClick={() => changeDrive('request')}
          disabled={!!(drive.pendingTutorId || drive.activeTutorId || busy)}>Request Drive</button>}
        {drive?.studentId === userId && drive.pendingTutorId && <>
          <button onClick={() => changeDrive('grant')} disabled={!!busy}>Grant Drive</button>
          <button onClick={() => changeDrive('revoke')} disabled={!!busy}>Decline</button>
        </>}
        {drive?.studentId === userId && drive.activeTutorId &&
          <button className="warning" onClick={() => changeDrive('revoke')} disabled={!!busy}>Release Drive</button>}
        <button className="primary" onClick={save} disabled={!canDrive || !!busy}><Save size={16}/> Save Revision</button>
        <button className="icon" title="Sign out" aria-label="Sign out" onClick={onSignOut}><LogOut size={17}/></button>
      </div>
    </header>

    <nav className="tabs" aria-label="Workspace sections">
      {panes.map(({title, icon: Icon}) => <button key={title} aria-current={pane === title ? 'page' : undefined}
        onClick={() => select(title)}><Icon size={16}/>{title}</button>)}
      {pane === 'Schematic' && sheets.length > 1 && <select aria-label="Schematic sheet"
        value={selectedSheet?.path} onChange={event => {
          setSchematicSheet(event.target.value); setPresenting(false); setFollowing(undefined); setPeers([]);
        }}>{sheets.map(sheet => <option key={sheet.path} value={sheet.path}>{sheet.path}</option>)}</select>}
      <button className="drawer-toggle" onClick={() => showDrawer(!drawer)} aria-pressed={drawer}>
        <PanelRight size={17}/> Review
      </button>
    </nav>

    {(error || notice || busy) && <div className={'feedback' + (error ? ' error' : '')} role={error ? 'alert' : 'status'}>
      {error || notice || 'Working…'}<button className="icon" aria-label="Dismiss message" onClick={() => {setError('');setNotice('');}}><X size={15}/></button>
    </div>}

    <div className={'content' + (drawer ? ' has-drawer' : '')}>
      <main className="work-area">
        {editorUrl && <div className="editor" hidden={pane !== 'Schematic' && pane !== 'PCB'}>
          <iframe key={probeInstance} allow="cross-origin-isolated"
            ref={frame} title={tool + ' native editor'} src={editorUrl + '&shellProbe=' + probeInstance}/>
        </div>}

        {pane === 'BOM & Parts' && <section className="panel parts">
          <header className="panel-title"><div><h1>BOM & Parts</h1><p>University Lab Starter Kit</p></div>
            {mfg && <a className="button" download href={download(mfg, 'bom.csv')}><ArrowDownToLine size={16}/> BOM CSV</a>}</header>
          <div className="tools">
            <label className="search"><ListFilter size={17}/><input aria-label="Search starter kit" placeholder="Search name, MPN or supplier SKU"
              value={partSearch} onChange={event => setPartSearch(event.target.value)}/></label>
            <label className="check"><input type="checkbox" checked={handSolderable} onChange={event => setHandSolderable(event.target.checked)}/> Hand-solderable</label>
            {policy && <label className="check kit"><input type="checkbox" checked={policy.allowed_kit_only}
              disabled={!['owner','tutor'].includes(role) || !!busy} onChange={event => {
                const value = event.target.checked;
                void act('kit-policy', async () => setPolicy(await api<Policy>(policyPath, 'PATCH', {allowed_kit_only: value})));
              }}/> Course Kit Lock</label>}
          </div>
          <div className="table-scroll"><table><thead><tr><th>Part</th><th>Manufacturer part number</th><th>Supplier SKU</th>
            <th>Footprint</th><th>Approval</th></tr></thead><tbody>
            {parts.map(part => <tr key={part.id}><td><strong>{part.name}</strong><small>{part.manufacturer}</small></td>
              <td className="mono">{part.mpn}</td><td className="mono">{part.supplier_sku}<small>{part.supplier}</small></td>
              <td className="mono">{part.footprint_ref}</td><td><span className="approval">{part.approval_status}</span></td></tr>)}
          </tbody></table>
          {!parts.length && <div className="empty">No parts match the current filters.</div>}</div>
        </section>}

        {pane === 'Revisions & Diff' && <section className="panel">
          <header className="panel-title"><div><h1>Revisions & Diff</h1><p>Compare saved schematic and PCB changes.</p></div></header>
          <div className="tools">
            <label>From<select aria-label="From" value={from} onChange={event => setFrom(event.target.value)}>
              <option value="">Select revision</option>{revisions.map(item => <option key={item.id} value={item.id}>{revision(item.generation)}</option>)}
            </select></label>
            <label>To<select aria-label="To" value={to} onChange={event => setTo(event.target.value)}>
              <option value="">Select revision</option>{revisions.map(item => <option key={item.id} value={item.id}>{revision(item.generation)}</option>)}
            </select></label>
            <button className="primary" disabled={!from || !to || from === to || !!busy} onClick={() => runCheck('visual_diff')}><GitCompare size={16}/> Compare revisions</button>
          </div>
          {diff ? <div className="diff-view"><div className="tools">
            <button aria-pressed={diffLayer==='pcb'} onClick={() => setDiffLayer('pcb')}>PCB overlay</button>
            <button aria-pressed={diffLayer==='schematic'} onClick={() => setDiffLayer('schematic')}>Schematic overlay</button>
            <a className="button" download href={jobPath + '/' + diff.id + '/files/visual-diff.json'}><ArrowDownToLine size={16}/> Electrical delta</a>
          </div><img alt={diffLayer + ' highlighted revision overlay'} src={jobPath + '/' + diff.id + '/files/' + diffLayer + '-overlay.png'}/>
            <details><summary>Structured delta</summary><pre>{JSON.stringify(diff.delta,null,2)}</pre></details>
          </div> : <div className="empty">Select two revisions to see what changed.</div>}
        </section>}

        {pane === 'Verify & Export' && <section className="panel">
          <header className="panel-title"><div><h1>Verify & Export</h1><p>{head ? revision(head.generation) : 'Current revision'} · Signed KiCad 10.0.7</p></div></header>
          <div className="check-grid">{jobKinds.map((check) => {
            const job = latestForRevision(check.id);
            return <article className="check-card" key={check.id}><ShieldCheck size={19}/><h2>{check.label}</h2>
              <p>{job ? job.findings === null ? 'Output ready' : job.findings + ' findings' : 'Awaiting verification'}</p>
              <button onClick={() => runCheck(check.id)} disabled={!!busy || !['owner','editor','tutor'].includes(role)}>{check.label}</button>
              {job && ['erc','drc'].includes(check.id) && <a className="report-link" download href={download(job, check.id + '.json')}>Download JSON</a>}
            </article>;
          })}</div>
        </section>}
      </main>

      {drawer && <aside className="drawer" aria-label="Review and exports">
        <header className="drawer-head"><MessageSquare size={17}/><h2>Review annotations</h2>
          <button className="icon" aria-label="Collapse review drawer" onClick={() => showDrawer(false)}><X size={17}/></button></header>
        <div className="drawer-body">
          <input aria-label="Filter review annotations" placeholder="Filter by component or net" value={reviewFilter}
            onChange={event => setReviewFilter(event.target.value)}/>
          {shown.length === 0 && <p className="muted review-empty">No annotations match this view.</p>}
          <div className="threads" aria-label="Review threads">{shown.map(row => <article key={row.id} className="thread">
            <header><strong>{row.created_by}</strong><span>{row.status}</span></header>
            <p>{row.body}</p>
            <small title={row.target_ref}>
              {revision(revisions.find(item => item.id === row.snapshot_id)?.generation ?? 1)} · {row.target_kind.replaceAll('_',' ')} · {row.target_ref}
            </small>
            {row.status === 'open' && role !== 'viewer' && <button onClick={() => setReplyTo(row.id)}>Reply</button>}
            {role !== 'viewer' && (role !== 'commenter' || userId === row.created_by) &&
              <button disabled={!!busy} onClick={() => void act('review-status', async () => {
                await api(reviewPath + '/' + row.id, 'PATCH', {status: row.status === 'open' ? 'resolved' : 'open'}); await refresh();
              })}>{row.status === 'open' ? 'Resolve' : 'Reopen'}</button>}
            {review.filter(child => child.parent_id === row.id).map(child => <div className="reply" key={child.id}>
              <strong>{child.created_by}</strong><p>{child.body}</p>
            </div>)}
          </article>)}</div>
          {role !== 'viewer' && <form className="review-form" onSubmit={postReview}>
            {replyTo ? <div className="tools"><span>Replying to a thread</span><button type="button" onClick={() => setReplyTo(undefined)}>Cancel reply</button></div> :
              <><label>Anchor type<select value={anchorKind} onChange={event => setAnchorKind(event.target.value)}>
                {reviewKinds.map(kind => <option key={kind} value={kind}>{kind.replaceAll('_',' ')}</option>)}
              </select></label>
              <label>Anchor reference<input value={anchorRef} onChange={event => setAnchorRef(event.target.value)} required placeholder="Component UUID, sheet, layer or net"/></label>
              <button className="pick" type="button" onClick={() => void pickSelected()}>Use selected component</button></>}
            <label>Comment<textarea value={comment} onChange={event => setComment(event.target.value)} required rows={2}/></label>
            <button className="primary" disabled={!!busy}>{replyTo ? 'Post reply' : 'Pin comment'}</button>
          </form>}
          <section className="drawer-block">
            <h2>Latest checks</h2>
            <dl>{[['erc','ERC'],['drc','DRC'],['mfg_pack','DFM']].map(([kind,label]) => {
              const job = latestForRevision(kind);
              return <div key={kind}><dt>{label}</dt><dd>{job ? job.findings === null ? 'Output checked' : job.findings + ' findings' : 'Pending'}</dd></div>;
            })}</dl>
          </section>
          <section className="drawer-block">
            <h2>Downloads</h2>
            {head && <a className="download" download href={'/api/v1/projects/' + projectId + '/native/' + head.id}><ArrowDownToLine size={15}/> Native KiCad archive</a>}
            {mfg ? <a className="download" download href={download(mfg, 'mfg_pack.zip')}><ArrowDownToLine size={15}/> Release-to-Manufacturing ZIP</a> :
              <span className="download disabled">Release-to-Manufacturing ZIP</span>}
            {mcad ? <a className="download" download href={download(mcad, 'mcad-package.zip')}><ArrowDownToLine size={15}/> ECAD–MCAD package</a> :
              <span className="download disabled">ECAD–MCAD package</span>}
          </section>
        </div>
      </aside>}
    </div>
  </div>;
}

function App() {
  const [user, setUser] = useState<string | null | undefined>();
  const [choices, setChoices] = useState<Project[]>([]);
  const projectId = new URLSearchParams(location.search).get('project');
  useEffect(() => {
    void api<{userId: string}>('/api/v1/shell/session')
      .then(session => setUser(session.userId)).catch(() => setUser(null));
  }, []);
  useEffect(() => {
    if (user && !projectId) {
      void api<{projects: Project[]}>('/api/v1/electronics_projects')
        .then(value => setChoices(value.projects)).catch(() => setChoices([]));
    }
  }, [user, projectId]);
  if (user === undefined) return <div className="loading">Opening the lab…</div>;
  if (!user) return <Login onLogin={setUser}/>;
  if (!projectId) return <main className="login"><div className="login-card"><Brand/><h1>Projects</h1>
    {choices.map(project => <a className="button" key={project.id} href={'/workspace?project=' + project.id}>{project.name}</a>)}
    {!choices.length && <p>No projects available for this account.</p>}
  </div></main>;
  return <Workspace userId={user} projectId={projectId} onSignOut={() => {void api('/api/v1/shell/session','DELETE').finally(() => setUser(null));}}/>;
}

createRoot(document.getElementById('root')!).render(<App/>);
