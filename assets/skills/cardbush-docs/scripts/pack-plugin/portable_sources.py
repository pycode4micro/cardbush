"""Build-only package sources. Never persist a builder's registry URL in the plugin."""
from dataclasses import dataclass
import os
import re
from urllib.parse import urlsplit


@dataclass(frozen=True)
class PackageSource:
    url: str
    selected_by: str

    def receipt(self):
        return {'host': urlsplit(self.url).hostname, 'selectedBy': self.selected_by}

    def npm_lock(self, lock):
        # npm's default host replacement drops registry subpaths. Only translate
        # canonical npm URLs, in the scratch lock. Preserve custom pins and SRI.
        if self.selected_by == 'default':
            return lock
        translated = {}
        for key, item in lock['packages'].items():
            url = urlsplit(item.get('resolved', ''))
            if url.hostname == 'registry.npmjs.org':
                if '..' in url.path.split('/') or url.query or url.fragment:
                    raise ValueError('Expected an ordinary registry tarball path')
                item = {**item, 'resolved': self.url.rstrip('/') + url.path}
            elif key and url.netloc != urlsplit(self.url).netloc:
                raise ValueError('Custom registry pin conflicts with selected mirror. Review the lockfile first.')
            translated[key] = item
        return {**lock, 'packages': translated}


def package_source(kind, mirror=None):
    key, default = {'python': ('PIP_INDEX_URL', 'https://pypi.org/simple'),
                    'node': ('NPM_CONFIG_REGISTRY', 'https://registry.npmjs.org/')}[kind]
    env = os.environ.get(key) or os.environ.get(key.lower())
    value = mirror if mirror is not None else env or default
    error = 'Use a trusted HTTPS package source without credentials, query or fragment'
    try:
        url = urlsplit(value)
        local = url.scheme == 'http' and url.hostname in ('127.0.0.1', '::1', 'localhost')
        if (not url.hostname or not (url.scheme == 'https' or local) or url.port == 0
                or url.username is not None or re.search(r'[\s\\?#\x00-\x1f]', value)):
            raise ValueError(error)
    except ValueError:
        raise ValueError(error) from None
    return PackageSource(value, 'option' if mirror is not None else key if env else 'default')


class DependencyError(ValueError):
    def __init__(self, source, code, detail=''):
        # URLs may contain proxy credentials or signed package URLs.
        safe = re.sub(r'(?i)\b[\w+.-]+://\S+', '<url>', detail)
        self.detail = {
            'status': 'failed', 'stage': 'dependencies', 'source': source.receipt(),
            'code': code, 'diagnostic': safe[-1000:],
            'hint': 'Check dependency versions and wheel/lock availability. For network errors retry with --mirror and a trusted index or registry.',
        }
        super().__init__(self.detail['diagnostic'] or code)
