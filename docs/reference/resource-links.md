# Rig resource links

Seats on the same host can maintain a catalog of external links for their rig:

```sh
rig resource link https://github.com/example/project/pull/42 --kind pr --ref queue-item-42
rig resource link https://gitlab.com/example/project/-/merge_requests/7 --kind mr --ref queue-item-43
rig resource link https://example.com/design --kind design --ref queue-item-42
rig resource list --json
rig resource unlink https://github.com/example/project/pull/42 --kind pr --ref queue-item-42
```

Kinds and work references are explicit. Repeating the same kind, URL, and reference is idempotent; different URL strings are distinct. Removing one reference leaves the others intact. The catalog is local to the rig and host. It neither contacts the URL nor changes the remote resource or the referenced work.
