"""Build importable Windows plugin folders from an explicit private build plan.

The plan and outputs are intentionally outside tracked source. This command never
starts business services, changes installed plugins, or copies user credentials.
"""
from __future__ import annotations
import json
from pathlib import Path
import shutil
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'assets/skills/cardbush-docs/scripts/pack-plugin'))
from portable_files import copy_source, private_file, package_path, staging
from portable_deps import node_runtime
from portable_sources import package_source


def build(plan):
    output = Path(plan['output']).resolve()
    launcher = Path(plan['launcher'])
    reports = []
    for item in plan['plugins']:
        source = Path(item['source'])
        destination = package_path(output, item['id'])
        with staging(source, destination) as target:
            for extra in item.get('extra', []):
                path = (target / extra['destination']).resolve()
                if not path.is_relative_to(target):
                    raise ValueError('Extra files must remain inside the plugin')
                copy_source(Path(extra['source']), path)
            kind = item['kind']
            dependencies = []
            if kind == 'python':
                from portable_python import copy_runtime
                deps = item['python']
                dependencies = copy_runtime(Path(deps['base']), Path(deps['site']), target / 'portable-runtime', deps['requirements'])
            elif kind == 'node':
                dependencies = node_runtime(target, Path(plan['node']), package_source(kind, item.get('mirror')))
            if kind in {'python', 'node'}:
                shutil.copy2(launcher, target / (item['id'] + '.exe'))
                config = {'executable': 'portable-runtime/' + ('python.exe' if kind == 'python' else 'node.exe'),
                          'args': (['-s', '-B'] if kind == 'python' else ['--no-global-search-paths']) + item['args'], 'environment': item.get('environment', {})}
                (target / 'portable-runtime.json').write_text(json.dumps(config, indent=2), encoding='utf-8')
                mcp = {'mcpServers': {item['server']: {'type': 'stdio', 'command': '${PLUGIN_ROOT}/' + item['id'] + '.exe', 'args': []}}}
                (target / '.mcp.json').write_text(json.dumps(mcp, indent=2), encoding='utf-8')
                # Remove alternate development launch configurations from the distribution.
                for name in ('mcp.json', 'mcp.posix.json'):
                    if (target / name).exists():
                        portable = {'$schema': 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', **mcp}
                        (target / name).write_text(json.dumps(portable, indent=2), encoding='utf-8')
            report = {'id': item['id'], 'kind': kind, 'dependencies': dependencies}
            (target / 'portable-build.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
        reports.append(report)
        print(json.dumps({'built': item['id'], 'dependencies': len(dependencies)}), flush=True)
    (output.parent / 'plugin-build-report.json').write_text(json.dumps(reports, indent=2), encoding='utf-8')

if __name__ == '__main__':
    build(json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig')))
