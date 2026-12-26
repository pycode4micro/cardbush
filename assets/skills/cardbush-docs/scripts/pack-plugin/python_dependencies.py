"""Static dependency rules shared by source installation and portable builds."""
import json
from pathlib import Path
import re
import sys
import sysconfig


def dependency_plan(stage, extras=None):
    project = stage / 'pyproject.toml'
    requirements = stage / 'requirements.txt'
    metadata = {}
    if project.is_file():
        import tomllib
        metadata = tomllib.loads(project.read_text(encoding='utf-8-sig'))
    config = metadata.get('project', {})
    if not isinstance(config, dict):
        raise ValueError('Expected a [project] table')
    if 'dependencies' in config.get('dynamic', []):
        raise ValueError('Dynamic dependencies require an explicit build plan')
    if 'dependencies' in config:
        specs = config['dependencies']
    elif requirements.is_file():
        specs = [entry for line in requirements.read_text(encoding='utf-8-sig').splitlines()
                 if (entry := line.partition('#')[0].strip())]
    elif project.is_file() and not config:
        raise ValueError('Expected static project dependencies or requirements.txt')
    else:
        specs = []
    if extras is not None:
        groups = config.get('optional-dependencies', {})
        if not isinstance(extras, list) or len(extras) > 16 or not isinstance(groups, dict) or not isinstance(specs, list):
            raise ValueError('Expected a list of static Python extras')
        specs = list(specs)
        seen = set()
        for name in extras:
            if not isinstance(name, str) or len(name) > 64 or not re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?', name):
                raise ValueError('Invalid Python extra name')
            if name in seen or not isinstance(groups.get(name), list):
                raise ValueError('Unknown or duplicate Python extra: ' + name)
            seen.add(name)
            specs.extend(groups[name])
    # Accept named distributions only. pip handles specifiers, extras and environment markers.
    # Do not let a requirements file inject options, recursive includes, local paths or VCS URLs.
    if not isinstance(specs, list) or any(not isinstance(spec, str) or
            not re.fullmatch(r"""[a-zA-Z0-9][a-zA-Z0-9._+\[\],;!~*() <=>'"\t-]*""", spec)
            or (stage.parent / spec).is_dir() for spec in specs):
        raise ValueError('Use named Python requirements, without paths, URLs or pip options')
    # Source projects can also expose their own modules through a build backend.
    return {'requirements': specs, 'installProject': bool(metadata.get('build-system') or config.get('name'))}


if __name__ == '__main__':
    import venv
    plan = dependency_plan(Path(sys.argv[1]), json.loads(sys.argv[3]))
    base = sys.argv[2]
    # No activation or pip in the plugin environment. Only the managed interpreter installs packages.
    venv.EnvBuilder(with_pip=False, symlinks=False).create(base)
    site = sysconfig.get_path('purelib', scheme='venv', vars={'base': base, 'platbase': base})
    print(json.dumps({'site': site, **plan}))
