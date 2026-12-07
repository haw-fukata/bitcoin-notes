#!/usr/bin/env python3
"""Prepare an isolated official Boltz regtest checkout. Does not start Docker."""
import argparse
import json
import subprocess
from pathlib import Path

COMMIT = 'ae600ed3190a7f1f8859d2dc6da0c8c85a245a59'
parser = argparse.ArgumentParser()
parser.add_argument('directory', type=Path, help='new directory outside this repository')
args = parser.parse_args()
root = args.directory.resolve()
if root.exists():
    raise SystemExit('Choose a new directory; existing regtest data is never overwritten.')
subprocess.run(['git', 'clone', 'https://github.com/BoltzExchange/regtest.git', str(root)], check=True)
subprocess.run(['git', 'checkout', '--detach', COMMIT], cwd=root, check=True)
config = json.loads(subprocess.check_output(['docker', 'compose', 'config', '--format', 'json'], cwd=root))
config['name'] = 'bitcoin-notes-boltz'
# These container names are referenced by the upstream config and verify.mjs.
existing = set(subprocess.check_output(['docker', 'ps', '-a', '--format', '{{.Names}}'], text=True).splitlines())
conflicts = existing & {s.get('container_name') for s in config['services'].values()}
if conflicts:
    raise SystemExit(f'Existing containers conflict: {sorted(conflicts)}')
manifest = Path(__file__).with_name('images.json')
images = json.loads(manifest.read_text()) if manifest.exists() else {}
for name, service in config['services'].items():
    service.pop('ports', None)
    if name == 'boltz-backend-nginx':
        service['ports'] = [{'target': 9001, 'published': '19001', 'host_ip': '127.0.0.1', 'protocol': 'tcp'}]
    if name == 'boltz-web-app':
        service['ports'] = [{'target': 80, 'published': '19080', 'host_ip': '127.0.0.1', 'protocol': 'tcp'}]
    service['platform'] = 'linux/amd64'
    service['image'] = images.get(service['image'], service['image'])
    for dependency in list(service.get('depends_on', {})):
        if dependency not in config['services']:
            assert service['depends_on'][dependency].get('required') is False
            del service['depends_on'][dependency]
for name, volume in config['volumes'].items():
    volume['name'] = 'bitcoin-notes-boltz-' + name
    if 'driver_opts' in volume:
        volume['driver_opts']['device'] = str((root / volume['driver_opts']['device']).resolve())
(root / 'compose.local.json').write_text(json.dumps(config, indent=2) + '\n')
print(f'Prepared {root}/compose.local.json')
print('Start with: docker compose -f compose.local.json up -d boltz-backend-nginx boltz-web-app scripts (from that directory)')
