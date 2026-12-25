# Local resource links

`rig resource link <kind> <url> <ref>` records an exact URL and work reference in the current rig's local catalog. References are `qitem:<id>` or `workflow:<id>` on the configured daemon. The link is saved even if the daemon reports that the work is missing or the lookup cannot be verified.

Use `rig resource --rig <name> list --json` from a plain terminal. A managed seat defaults to its own rig. `rig resource unlink <kind> <url> <ref>` removes only the exact record. These commands do not change the referenced work or contact the remote URL.

The catalog stores URLs exactly as supplied, and `list` prints them. Do not put secrets in catalog URLs.
