// Windows CPython's mkdir(0700) replaces inherited ACLs. The task's own
// scratch tree already has a protected DACL, including its AppContainer SID.
// Limit the adaptation to tempfile and descendants directly under that root.
export const windowsPythonScratch = String.raw`
def _cardbush_install_scratch(scratch):
    import os, tempfile

    root = os.path.normcase(os.path.realpath(scratch))
    if os.path.normcase(os.path.realpath(tempfile.gettempdir())) != root:
        return
    original = tempfile._os

    class ScratchOS:
        def __getattr__(self, name):
            return getattr(original, name)

        def mkdir(self, path, mode=0o777):
            parent = os.path.normcase(os.path.realpath(os.path.dirname(os.fsdecode(path))))
            return original.mkdir(path, 0o777 if mode == 0o700 and parent == root else mode)

    tempfile._os = ScratchOS()
`;
