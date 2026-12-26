"""Build one importable Windows plugin from a source directory."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from portable_deps import managed_runtime, node_runtime, python_runtime
from portable_files import package_path, read_json, staging, write_json
from portable_sources import DependencyError, package_source


def package(source: Path, output: Path, mirror=None):
    if not source.is_dir() or source.is_symlink() or os.path.isjunction(source):
        raise ValueError('Expected an ordinary source directory')
    manifest = source / 'plugin.json'
    if manifest.is_symlink():
        raise ValueError('Linked manifest')
    plugin = read_json(manifest)
    if plugin.get('$schema') != 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' or not plugin.get('version'):
        raise ValueError('Expected a versioned Agent Plugins 1.0.0 manifest')
    target = package_path(output.resolve(), plugin['name'])
    with staging(source, target) as stage:
        if read_json(stage / 'plugin.json') != plugin:
            raise ValueError('Source manifest changed during packaging')
        if plugin.get('cardbush', {}).get('runtime', {}).get('mcpServersByPlatform'):
            raise ValueError('Platform-specific overrides require an explicit build plan')
        declaration = read_json(stage / 'mcp.json')
        if declaration.get('$schema') != 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json':
            raise ValueError('Expected an Agent Plugins 1.0.0 MCP manifest')
        servers = declaration['mcpServers']
        if not isinstance(servers, dict) or len(servers) != 1:
            raise ValueError('Expected one local MCP service per portable build')
        server, = servers
        entry = servers[server]
        if entry.get('type') != 'stdio' or entry.get('cwd', '.') not in ('.', './', '${PLUGIN_ROOT}'):
            raise ValueError('Expected a stdio service at the plugin root')
        alias = entry['command'].lower().removesuffix('.exe')
        kind = 'python' if alias == 'python3' else alias
        if kind not in ('python', 'node'):
            raise ValueError('Expected a python, python3 or node source entry')
        args = entry.get('args', [])
        if not isinstance(args, list) or not args or not all(isinstance(arg, str) for arg in args):
            raise ValueError('Expected the source entry arguments')
        if any(Path(arg).anchor or '..' in Path(arg).parts for arg in args):
            raise ValueError('Use plugin-relative arguments')
        script = next((arg for arg in args if arg.endswith(('.py', '.js', '.cjs', '.mjs'))), None)
        if script:
            path = Path(script.removeprefix('${PLUGIN_ROOT}/').removeprefix('${PLUGIN_ROOT}\\'))
            if path.anchor or not (stage / path).is_file():
                raise ValueError(f'Missing plugin entry: {script}')
        overlay = stage / '.mcp.json'
        original = read_json(overlay) if overlay.exists() else None
        if original is not None and set(original['mcpServers']) != {server}:
            raise ValueError('Mismatched MCP manifests')
        executable, version = managed_runtime(kind)
        registry = package_source(kind, mirror)
        if kind == 'python':
            dependencies = python_runtime(stage, executable, registry)
            # import site in the Windows ._pth is needed by wheel hooks, but may
            # also enable the account's roaming site-packages unless -s is set.
            entry['args'] = ['-s', '-B', *(args[1:] if args[0] == '-B' else args)]
        else:
            dependencies = node_runtime(stage, executable, registry)
            entry['args'] = ['--no-global-search-paths', *args]
            entry['env'] = {**entry.get('env', {}), 'NODE_OPTIONS': '', 'NODE_PATH': ''}
        entry['command'] = '${PLUGIN_ROOT}/portable-runtime/' + executable.name
        write_json(stage / 'mcp.json', declaration)
        # An optional development mirror must not launch the system interpreter.
        if original is not None:
            original['mcpServers'][server].update(entry)
            write_json(overlay, original)
        report = {'id': plugin['name'], 'version': plugin['version'], 'server': server, 'kind': kind,
                  'runtimeVersion': version, 'dependencies': dependencies}
        write_json(stage / 'portable-build.json', report)
    return {**report, 'status': 'built', 'dependencies': len(dependencies), 'path': str(target),
            'source': registry.receipt()}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('--output', required=True, type=Path, help='Parent of the new plugin directory')
    parser.add_argument('--mirror', help='Trusted PyPI simple index or npm registry for this build only')
    options = parser.parse_args()
    try:
        if sys.platform != 'win32':
            raise ValueError('Portable builds currently target Windows')
        print(json.dumps(package(options.source, options.output, options.mirror)))
    except DependencyError as error:
        parser.exit(1, json.dumps(error.detail) + '\n')
    except (ValueError, KeyError, OSError, AttributeError, TypeError, subprocess.TimeoutExpired) as error:
        parser.exit(1, json.dumps({'status': 'failed', 'stage': 'build', 'diagnostic': str(error)}) + '\n')
