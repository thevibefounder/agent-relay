# macOS only. Invoke through /usr/bin/python3 -I -B. No ambient provider secrets.
import argparse
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
SOCKET_ROOT = Path('/private/tmp') / ('relay-' + str(os.getuid()))
BRIDGE = HERE / 'bridge'
SERVER = HERE.parent / 'dist/server.mjs'


def require(ok):
    if not ok:
        raise ValueError('shared registration unavailable')


def identity(path):
    path = Path(path)
    require(path.is_absolute() and os.access(path, os.R_OK))
    target = path.resolve(strict=True)
    info = target.stat()
    require(stat.S_ISREG(info.st_mode) and not info.st_mode & 0o022)
    digest = hashlib.sha256()
    with target.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return [str(target), digest.hexdigest()]


def private(info, kind, mode=0o600):
    require(kind(info.st_mode) and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == mode)


def provenance():
    for name in ('AGENT_RELAY_DEPTH', 'AGENT_ROUTER_DEPTH'):
        require(os.getenv(name, '0') == '0')
    # Check every client, including a new client of an already-running broker.
    pid = os.getppid()
    require(pid > 1)
    for _ in range(32):
        if pid == 1:
            return
        line = subprocess.check_output(
            ['/bin/ps', '-ww', '-p', str(pid), '-o', 'ppid=,command='],
            timeout=2, text=True, env={'PATH': '/usr/bin:/bin'})
        parent, command = line.strip().split(None, 1)
        require(not re.search(r'router/(src|dist)/server\.mjs(?:\s|$)', command))
        pid = int(parent)
    raise ValueError('ancestry unavailable')


def registration(a):
    require(sys.platform == 'darwin' and sys.flags.isolated and sys.dont_write_bytecode)
    require(os.getenv('AGENT_RELAY_PROJECT', a.project) == a.project)
    for prefix in ('AGENT_RELAY_', 'AGENT_ROUTER_'):
        require(not any(os.getenv(prefix + k) for k in ('ROOTS', 'DEFAULT_CWD')))
    policy = Path(os.environ['AGENT_RELAY_CONFIG'])
    require(policy == policy.resolve(strict=True))
    private(policy.lstat(), stat.S_ISREG)
    private(policy.parent.lstat(), stat.S_ISDIR, 0o700)
    raw = policy.read_bytes()
    config = json.loads(raw)
    project, = config['projects']
    require(config['version'] == 2 and project['id'] == a.project
            and project['coordinator'] == a.host and project['agents'])
    paths = [a.node, a.parent, SERVER, HERE / 'launch.py', BRIDGE]
    for agent in project['agents']:
        require(agent['can_write'] is False and agent['target'] in ('claude', 'grok'))
        require(agent['target'] != 'grok' or a.with_grok)
        paths.append(config['cli_paths'][agent['target']])
    if 'stepledger_cli' in project:
        paths.append(project['stepledger_cli'])
    files = {str(p): identity(p) for p in paths}
    require(all(os.access(p, os.X_OK) for p in paths if p not in (SERVER, HERE / 'launch.py')))
    env = {key: os.environ[key] for key in ('HOME', 'STEPLEDGER_HOME') if key in os.environ}
    require(Path(env['HOME']).is_absolute())
    env.update(PATH='/usr/bin:/bin:/usr/sbin:/sbin', LANG='en_US.UTF-8',
               AGENT_RELAY_CONFIG=str(policy), AGENT_RELAY_DEPTH='0', AGENT_ROUTER_DEPTH='0')
    args = ['--host', a.host, '--project', a.project] + (['--with-grok'] if a.with_grok else [])
    if a.bind_claude_worker:
        require(project.get('stepledger_cli') and any(x['target'] == 'claude' for x in project['agents']))
        args.append('--bind-claude-worker')
    spec = dict(version='0.7.0', files=files, env=env, args=args, node=a.node, parent=a.parent,
                bridge=str(BRIDGE), config=hashlib.sha256(raw).hexdigest(), server=str(SERVER))
    packed = json.dumps(spec, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
    return hashlib.sha256(packed.encode()).hexdigest(), packed, spec


def clear_stale(path):
    try:
        before = path.lstat()
    except FileNotFoundError:
        return
    private(before, stat.S_ISSOCK)
    with socket.socket(socket.AF_UNIX) as probe:
        probe.settimeout(0.5)
        require(probe.connect_ex(str(path)) == errno.ECONNREFUSED)
    require(os.path.samestat(before, path.lstat()))
    path.unlink()


def start(a, key, packed, spec):
    os.umask(0o077)
    SOCKET_ROOT.mkdir(mode=0o700, exist_ok=True)
    private(SOCKET_ROOT.lstat(), stat.S_ISDIR, 0o700)
    directory = SOCKET_ROOT / key[:40]
    directory.mkdir(mode=0o700, exist_ok=True)
    private(directory.lstat(), stat.S_ISDIR, 0o700)
    admission = os.open(directory / 'admission', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    private(os.fstat(admission), stat.S_ISREG)
    require(os.fstat(admission).st_nlink == 1)
    for _ in range(100):  # Bounded 2s. A retiring broker holds LOCK_EX only briefly.
        try:
            fcntl.flock(admission, fcntl.LOCK_SH | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            time.sleep(0.02)
    else:
        raise RuntimeError('admission busy')
    lock = os.open(directory / 'lease', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    private(os.fstat(lock), stat.S_ISREG)
    require(os.fstat(lock).st_nlink == 1)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        pass  # The winner owns startup and cleanup, even while starting up.
    else:
        clear_stale(directory / 'ipc')
        nonce = directory / ('nonce-' + os.urandom(12).hex())
        with nonce.open('xb') as out:
            out.write(os.urandom(32))
        os.replace(nonce, directory / 'nonce')
        # The detached broker holds the open file description until it exits.
        subprocess.Popen([a.node, SERVER, *spec['args'], '--shared', key],
                         env=dict(spec['env'], RELAY_SCOPE=packed, RELAY_LEASE=str(lock)),
                         pass_fds=(lock,), start_new_session=True, cwd=directory,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL)
    os.close(lock)
    # The bridge keeps LOCK_SH until it exits. Popen close_fds kept it from the broker.
    os.set_inheritable(admission, True)
    os.execve(BRIDGE, [str(BRIDGE), str(directory)], spec['env'])


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('--node', required=True)
    parser.add_argument('--parent', required=True)
    parser.add_argument('--host', choices=['codex'], required=True)
    parser.add_argument('--project', required=True)
    parser.add_argument('--with-grok', action='store_true')
    parser.add_argument('--bind-claude-worker', action='store_true')
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--print-pin', action='store_true')
    mode.add_argument('--pin')
    args = parser.parse_args()
    options = [s.split('=')[0] for s in sys.argv[1:] if s.startswith('--')]
    require(len(set(options)) == len(options) and re.fullmatch('[a-z0-9][a-z0-9._-]{0,63}', args.project))
    key, packed, spec = registration(args)
    if args.print_pin:
        print(key)
        return
    require(key == args.pin)
    provenance()
    start(args, key, packed, spec)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, RuntimeError, subprocess.SubprocessError):
        sys.exit('Shared Relay refused startup. Verify registration, ancestry, private files and pin.')
