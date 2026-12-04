// Launched with -I in the dependency sandbox. Paths and package names are
// provided as data through argv and the verified batch file.
export const verifyPreparedPythonPackages = `
import importlib
import importlib.metadata
import json
from pathlib import Path
import sys
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.utils import canonicalize_name
from pip._vendor.packaging.version import Version

root = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(root))
distributions = {canonicalize_name(d.metadata["Name"]): d for d in importlib.metadata.distributions(path=[str(root)])}
for item in json.loads(Path(sys.argv[2]).read_text(encoding="utf-8")):
    package = distributions[item["name"]]
    if Version(package.version) != Version(item["version"]):
        raise RuntimeError(f'Unexpected installed version for {item["name"]}: {package.version}')
    for entry in package.requires or ():
        dependency = Requirement(entry)
        if dependency.marker and not dependency.marker.evaluate({"extra": ""}):
            continue
        available = distributions.get(canonicalize_name(dependency.name))
        if not available or not dependency.specifier.contains(available.version, prereleases=True):
            raise RuntimeError(f'{item["name"]} requires {dependency}; include a compatible pinned wheel in the batch.')
    for name in item["imports"]:
        module = importlib.import_module(name)
        paths = [module.__file__] if getattr(module, "__file__", None) else list(getattr(module, "__path__", ()))
        if not paths or any(not Path(path).resolve().is_relative_to(root) for path in paths):
            raise RuntimeError(f'{name} was not loaded from the prepared task dependencies.')
`;
