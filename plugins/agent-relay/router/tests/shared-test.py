# macOS integration using disposable projects and a fake provider.
import ctypes
import json
import os
from pathlib import Path
import select
import shutil
import socket
import stat
import struct
import subprocess as sp
import tempfile
import time

ROUTER = Path(__file__).resolve().parents[1]
NODE = Path(shutil.which('node')).resolve()
PYTHON = '/usr/bin/python3'
LIB = ctypes.CDLL('/usr/lib/libproc.dylib')
parent = ctypes.create_string_buffer(4096)
assert LIB.proc_pidpath(os.getpid(), parent, len(parent)) > 0
PARENT = os.fsdecode(parent.value)
os.umask(0o077)


def eventually(test, limit=8):
    until = time.monotonic() + limit
    while time.monotonic() < until:
        if test():
            return
        time.sleep(.05)
    raise AssertionError('timeout awaiting fixture')


def rpc(p, method, params, notify=False):
    msg = dict(jsonrpc='2.0', method=method, params=params)
    if not notify:
        msg['id'] = 7  # Intentionally identical across channels.
    p.stdin.write(json.dumps(msg).encode() + b'\n')
    p.stdin.flush()
    if notify:
        return
    assert select.select([p.stdout], [], [], 15)[0], method
    line = p.stdout.readline()
    assert line, (method, p.poll(), p.stderr.read(512))
    reply = json.loads(line)
    assert reply.get('id') == 7 and 'result' in reply, reply
    return reply['result']


def hello(p):
    response = rpc(p, 'initialize', dict(protocolVersion='2024-11-05', capabilities={},
                                         clientInfo=dict(name='test', version='1')))
    assert response['serverInfo']['version'] == '0.7.0'
    rpc(p, 'notifications/initialized', {}, True)
    assert len(rpc(p, 'tools/list', {})['tools']) == 4
    return p


def call(p, name, **kwargs):
    return rpc(p, 'tools/call', dict(name=name, arguments=kwargs))


def close(p):
    if not p.stdin.closed:
        p.stdin.close()
    assert p.wait(timeout=6) == 0, p.stderr.read(512)


def peer_pid(p):
    assert select.select([p.stderr], [], [], 5)[0], 'no peer pid'
    line = p.stderr.readline().split()
    assert len(line) == 2 and line[0] == b'peer', line
    return int(line[1])


def server_pid(endpoint):
    with socket.socket(socket.AF_UNIX) as probe:
        probe.connect(str(endpoint))
        return struct.unpack('i', probe.getsockopt(0, 2, 4))[0]


def test(folder, processes):
    runtime = folder / 'runtime'
    (runtime / 'dist').mkdir(parents=True)
    shared = runtime / 'shared'
    shared.mkdir()
    server = runtime / 'dist/server.mjs'
    launcher = shared / 'launch.py'
    bridge = shared / 'bridge'
    shutil.copyfile(ROUTER / 'dist/server.mjs', server)
    # Socket mode must come from bind under umask 0177. A post-listen chmod reopens the 0700 window.
    assert 'chmodSync(endpoint' not in server.read_text()
    shutil.copyfile(ROUTER / 'shared/launch.py', launcher)
    # This hook exists only in the disposable launcher. Compute its pin afterwards.
    hook = '    os.execve(BRIDGE,'
    source = launcher.read_text()
    assert source.count(hook) == 1
    launcher.write_text(source.replace(hook, """    if os.getenv('TEST_PAUSE'):
        import time
        (HERE / 'waiting').touch()
        deadline = time.monotonic() + 25
        while not (HERE / 'proceed').exists():
            require(time.monotonic() < deadline)
            time.sleep(.05)
""" + hook))
    # Test-only bridge reports the PID of its established broker peer on stderr.
    source = (ROUTER / 'shared/bridge.c').read_text()
    hook = 'int fd = attach(argv[1]);'
    assert source.count(hook) == 1
    sp.run(['/usr/bin/cc', '-Wall', '-Werror', '-O2', '-x', 'c', '-', '-o', bridge], text=True, check=True,
           input=source.replace(hook, hook + ' { pid_t q = 0; socklen_t m = sizeof q; check(!getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &q, &m)); dprintf(2, "peer %d%c", q, 10); }'))
    project = folder / 'checkout'
    project.mkdir()
    mock = folder / 'fake'
    mock.write_text("""#!/bin/sh
case "$*" in
 *"auth status"*) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'; exit;;
esac
if /usr/bin/grep -q 'Approved project fact'; then
  echo fact >> calls
  echo '{"result":"approved-echo:csv","is_error":false,"session_id":"private-test"}'
  exit 0
fi
echo call >> calls
while [ ! -e finish ]; do /bin/sleep 0.05; done
echo '{"result":"synthetic verdict","is_error":false}'
""")
    mock.chmod(0o700)
    policy = folder / 'policy' / 'config.json'
    policy.parent.mkdir()
    policy.write_text(json.dumps(dict(version=2, cli_paths=dict(claude=str(mock)), projects=[
        dict(id='sample', root=str(project), coordinator='codex',
             agents=[dict(id='fake', target='claude', role='reviewer', can_write=False,
                          auth_method='claude.ai')])])))
    env = dict(HOME=str(folder), AGENT_RELAY_CONFIG=str(policy), PATH='/usr/bin:/bin')
    args = [PYTHON, '-I', '-B', launcher, '--node', NODE, '--parent', PARENT,
            '--host', 'codex', '--project', 'sample']

    def pin(e):
        return sp.check_output([*args, '--print-pin'], env=e, text=True).strip()

    def start(e=env, override=None):
        cmd = override or [*args, '--pin', key]
        p = sp.Popen(cmd, env=e, cwd=folder, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE)
        processes.append(p)
        return p

    def ask(p, path=project):
        return call(p, 'ask_agent', agent='claude', task='Check fixture', expected_project_root=str(path))

    def get(p, job):
        return call(p, 'get_result', job_id=job, expected_project_root=str(project))

    key = pin(env)
    directory = Path('/private/tmp') / ('relay-' + str(os.getuid())) / key[:40]
    endpoint = directory / 'ipc'
    first, second = start(), start()
    hello(first)
    broker = server_pid(endpoint)
    # The test and launcher both run under umask 077. Cold startup only succeeds when the
    # broker's listen callback sees an owner-only 0600 socket; nothing chmods it afterwards.
    info = endpoint.lstat()
    assert stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid(), info
    assert stat.S_IMODE(info.st_mode) == 0o600, oct(info.st_mode)
    hello(second)
    assert broker == server_pid(endpoint)
    assert peer_pid(first) == peer_pid(second) == broker
    print('Two channels, one broker', broker, flush=True)
    assert ask(first, folder).get('isError')
    assert call(first, 'ask_agent', agent='claude', task='test', mode='edit',
                expected_project_root=str(project)).get('isError')
    assert not (project / 'calls').exists()
    jobs = [ask(p)['structuredContent']['job_id'] for p in (first, second)]
    assert jobs[0] != jobs[1]
    calls = project / 'calls'
    eventually(lambda: calls.exists() and len(calls.read_text().splitlines()) == 2)
    # A non-durable job (not ephemeral, no StepLedger) stays with its origin.
    kept = call(second, 'ask_agent', agent='claude', task='Check fixture', ephemeral=False,
                expected_project_root=str(project))['structuredContent']['job_id']
    eventually(lambda: len(calls.read_text().splitlines()) == 3)
    assert get(first, kept).get('isError')
    assert get(second, kept)['structuredContent']['status'] == 'running'
    assert call(second, 'cancel', job_id=kept)['structuredContent']['status'] == 'cancelling'
    eventually(lambda: get(second, kept)['structuredContent']['status'] == 'cancelled')
    assert get(first, kept).get('isError')
    assert call(first, 'cancel', job_id=jobs[1]).get('isError')
    assert call(first, 'get_result', job_id=jobs[1]).get('isError')
    assert call(first, 'cancel', job_id=jobs[0])['structuredContent']['status'] == 'cancelling'
    eventually(lambda: get(first, jobs[0])['structuredContent']['status'] == 'cancelled')
    assert get(second, jobs[1])['structuredContent']['status'] == 'running'
    close(first)
    close(second)
    time.sleep(16)  # longer than broker idle grace, with a job still running
    assert server_pid(endpoint) == broker
    (project / 'finish').touch()
    third = hello(start())
    eventually(lambda: get(third, jobs[1])['structuredContent']['status'] == 'completed')
    assert get(third, jobs[1])['structuredContent']['answer'] == 'synthetic verdict'
    print('Passed cancellation and disconnect recovery', flush=True)
    close(third)

    def denied(p):
        out, err = p.communicate(b'', timeout=13)
        assert p.returncode and not out, (p.returncode, err[:120])

    def runtime_for(digest):
        return directory.parent / digest[:40]

    # Tracking is explicit, requires a ledger, and changes the broker identity.
    bound = [*args, '--bind-claude-worker']
    denied(start(override=[*bound, '--print-pin']))
    tracked = folder / 'tracked' / 'config.json'
    tracked.parent.mkdir()
    settings = json.loads(policy.read_bytes())
    ledger = folder / 'ledger'
    ledger.write_text("""#!/usr/bin/python3
import json, sys
from pathlib import Path
cmd = sys.argv[4]
if cmd == 'bind-worker':
    Path('bound').touch()
    sys.exit(2)
body = json.load(sys.stdin)
print(json.dumps(dict(schema_version=1, project=sys.argv[2], created=True,
                      run_id=body['run_id'], event_id=body.get('event_id'))))
""")
    ledger.chmod(0o700)
    settings['projects'][0]['stepledger_cli'] = str(ledger)
    tracked.write_text(json.dumps(settings))
    tracking = dict(env, AGENT_RELAY_CONFIG=str(tracked))
    plain_key = pin(tracking)
    bound_key = sp.check_output([*bound, '--print-pin'], env=tracking, text=True).strip()
    assert plain_key != bound_key
    denied(start(tracking, [*bound, '--pin', plain_key]))
    denied(start(tracking, [*args, '--pin', bound_key]))
    denied(start(tracking, [*bound, '--bind-claude-worker', '--pin', bound_key]))
    client = hello(start(tracking, [*bound, '--pin', bound_key]))
    refused = ask(client)['structuredContent']['job_id']
    eventually(lambda: get(client, refused)['structuredContent']['status'] in ('unknown', 'failed'))
    assert (folder / 'bound').exists() and len(calls.read_text().splitlines()) == 3
    close(client)
    print('Passed distinct binding pin and refusal before Claude dispatch', flush=True)

    # Distinct config directories with identical bytes must not share receipts.
    alias = folder / 'separate' / 'config.json'
    alias.parent.mkdir()
    shutil.copyfile(policy, alias)
    other = dict(env, AGENT_RELAY_CONFIG=str(alias))
    other_key = pin(other)
    assert other_key != key
    denied(start(other))
    twin = hello(start(other, [*args, '--pin', other_key]))
    assert server_pid(runtime_for(other_key) / 'ipc') != broker
    assert get(twin, jobs[1]).get('isError')
    close(twin)
    denied(start(dict(env, AGENT_RELAY_DEPTH='1')))
    denied(start(dict(env, STEPLEDGER_HOME=str(folder))))
    denied(start(override=[*args, '--with-grok', '--pin', key]))
    denied(start(override=[*args, '--pin', 'f' * 64]))
    # Malformed, duplicate or implied shared mode never falls back to stock.
    plain = [NODE, server, '--host', 'codex', '--project', 'sample']
    for extra, e in ((['--shared=bad'], env), (['--shared', '--shared', key], env),
                     ([], dict(env, RELAY_SCOPE='{}')), ([], dict(env, RELAY_LEASE='3'))):
        denied(start(e, [*plain, *extra]))
    fourth = hello(start())

    # Auth fails even if an unrelated process knows the endpoint and/or nonce.
    for token in (bytes(32), (directory / 'nonce').read_bytes()):
        with socket.socket(socket.AF_UNIX) as bad:
            bad.settimeout(4)
            bad.connect(str(endpoint))
            bad.sendall(token)
            assert bad.recv(1) == b''
    # Simulate a foreign kernel effective UID on both sides in a test binary.
    code = (ROUTER / 'shared/bridge.c').read_text()
    assert code.count('&& uid == getuid()') == 1
    fake = folder / 'foreign'
    sp.run(['/usr/bin/cc', '-x', 'c', '-', '-o', fake],
           input=code.replace('&& uid == getuid()', '&& uid == getuid()+1'), text=True, check=True)
    denied(start(dict(env, AGENT_RELAY_DEPTH='0', AGENT_ROUTER_DEPTH='0'), [fake, directory]))
    client, remote = socket.socketpair()
    with client, remote:
        check = sp.run([fake, '--accept', PARENT, PARENT], stdin=client,
                       capture_output=True, timeout=3)
        assert check.returncode != 0
    # Wrong credentials on an otherwise correct shared key cannot be ignored.
    # Even the real bridge is rejected when its parent is not the pinned host.
    invalid = [str(NODE) if v == PARENT else v for v in args]
    invalid_key = sp.check_output([*invalid, '--print-pin'], env=env, text=True).strip()
    denied(start(override=[*invalid, '--pin', invalid_key]))
    admission = directory / 'admission'
    assert stat.S_IMODE(admission.stat().st_mode) == 0o600
    admission.chmod(0o644)
    try:
        denied(start())
    finally:
        admission.chmod(0o600)
    directory.chmod(0o755)
    denied(start())
    directory.chmod(0o700)
    assert server_pid(endpoint) == broker
    print('Passed identity, registration and depth checks', flush=True)

    # A competing process holding a live but unresponsive endpoint must survive.
    env_x = dict(env, STEPLEDGER_HOME=str(folder / 'other'))
    x = pin(env_x)
    place = runtime_for(x)
    place.mkdir()
    path = place / 'ipc'
    with socket.socket(socket.AF_UNIX) as live:
        live.bind(str(path))
        path.chmod(0o600)
        live.listen()
        inode = path.lstat().st_ino
        denied(start(env_x, [*args, '--pin', x]))
        assert path.lstat().st_ino == inode
    # Same endpoint is now stale, so an exclusive lease holder can replace it.
    clean = hello(start(env_x, [*args, '--pin', x]))
    close(clean)
    unsafe = dict(env, STEPLEDGER_HOME=str(folder / 'unsafe'))
    unsafe_key = pin(unsafe)
    unsafe_path = runtime_for(unsafe_key)
    unsafe_path.symlink_to(folder, target_is_directory=True)
    try:
        denied(start(unsafe, [*args, '--pin', unsafe_key]))
    finally:
        unsafe_path.unlink()
    print('Passed live and stale socket protection', flush=True)

    # One of 32 slots remains occupied by fourth.
    peers = [hello(start()) for _ in range(31)]
    denied(start())
    for peer in peers:
        close(peer)
    assert server_pid(endpoint) == broker
    print('Passed client limit', flush=True)

    # A writable policy must never produce a valid shared pin.
    policy_bytes = policy.read_bytes()
    policy.write_bytes(policy_bytes.replace(b'"can_write": false', b'"can_write": true'))
    denied(start(override=[*args, '--print-pin']))
    policy.write_bytes(policy_bytes)
    # A real bridge from the trusted parent connects directly. Control first, then stale policy.
    direct = dict(env, AGENT_RELAY_DEPTH='0', AGENT_ROUTER_DEPTH='0')
    close(hello(start(direct, [bridge, directory])))
    policy.write_bytes(policy_bytes + b'\n')
    denied(start(direct, [bridge, directory]))
    policy.write_bytes(policy_bytes)
    close(hello(start(direct, [bridge, directory])))
    assert server_pid(endpoint) == broker
    # Stall a real adapter launch after lease selection but before exec. The last
    # connected client exits, and the old idle deadline passes in that gap.
    marker = shared / 'waiting'
    pending = start(dict(env, TEST_PAUSE='1'))
    eventually(marker.exists)
    close(fourth)
    time.sleep(16)
    (shared / 'proceed').touch()
    hello(pending)
    assert peer_pid(pending) == broker
    fourth = pending
    print('Passed registration overlapping idle retirement', flush=True)

    # Pinned bytes changed under a connected client, then restored.
    for file in (policy, mock, server):
        old = file.read_bytes()
        file.write_bytes(old + b'\n')
        assert pin(env) != key
        denied(start())
        assert ask(fourth).get('isError')
        file.write_bytes(old)
    close(fourth)
    eventually(lambda: not endpoint.exists(), 26)
    restarted = hello(start())
    assert server_pid(endpoint) != broker
    assert get(restarted, jobs[1])['structuredContent']['answer'] == 'synthetic verdict'
    close(restarted)
    # Explicit stock rollback uses the original receipt, never another worker.
    stock = hello(start(override=[NODE, server, '--host', 'codex', '--project', 'sample']))
    assert get(stock, jobs[1])['structuredContent']['answer'] == 'synthetic verdict'
    close(stock)
    assert len(calls.read_text().splitlines()) == 3
    print('Passed pin drift, idle retirement, restart and stock rollback', flush=True)

    # A non-ephemeral answer may echo the approved fact. Keep it on its own channel.
    decisions = folder / 'decisions.json'
    decisions.write_text(json.dumps(dict(format='csv')))
    for action in (['connect', 'notes', '--file', decisions, '--fact', 'format', '--values', 'csv,json'],
                   ['share', 'notes', '--to', 'fake']):
        sp.check_output([NODE, ROUTER / 'dist/relay.mjs', 'connections', *action,
                         '--project', 'sample', '--config', tracked], env=tracking, cwd=folder)
    tracked_args = [*args, '--pin', plain_key]
    owner, reader = [hello(start(tracking, tracked_args)) for _ in range(2)]
    private = call(owner, 'ask_agent', agent='claude', task='Review format', ephemeral=False,
                   expected_project_root=str(project), app_fact=dict(app='notes', fact='format'))
    jid = private['structuredContent']['job_id']
    original = call(owner, 'get_result', job_id=jid, expected_project_root=str(project),
                    wait_seconds=8)['structuredContent']
    assert original['status'] == 'completed' and original['answer'] == 'approved-echo:csv'
    assert not original['can_continue']
    close(owner)
    result, = tracked.parent.glob('jobs-*/' + jid + '.result.json')
    assert not {'answer', 'stderr', 'session_id'} & json.loads(result.read_text()).keys()

    def status_only():
        recovered = get(reader, jid)['structuredContent']
        assert recovered['status'] == 'completed' and recovered['job_id'] == jid
        assert recovered['can_continue'] is False
        assert recovered.keys() <= {'job_id', 'status', 'started_at', 'last_activity_at', 'elapsed_ms', 'can_continue'}

    status_only()
    # Simulate a full pre-upgrade receipt in this disposable store. Recovery must leave it intact.
    legacy = json.dumps(original)
    result.write_text(legacy)
    status_only()
    assert result.read_text() == legacy
    assert call(reader, 'ask_agent', agent='claude', task='Again', continue_from=jid,
                expected_project_root=str(project)).get('isError')
    # Older ephemeral receipts must also suppress the answer after authorization.
    start_record = result.with_name(jid + '.start.json')
    binding = json.loads(start_record.read_text())
    assert binding['binding']['appFact'] is True
    binding['binding']['ephemeral'] = True
    start_record.write_text(json.dumps(binding))
    status_only()
    close(reader)
    assert len(calls.read_text().splitlines()) == 4
    print('Passed private app answer isolation for new and legacy StepLedger receipts', flush=True)

if __name__ == '__main__':
    processes = []
    with tempfile.TemporaryDirectory() as path:
        try:
            test(Path(path).resolve(), processes)
        finally:
            (Path(path) / 'checkout' / 'finish').touch()
            for child in processes:
                if not child.stdin.closed:
                    child.stdin.close()
                if child.poll() is None:
                    child.wait(timeout=12)
