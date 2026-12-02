# Local resource links

`rig resource link <kind> <url> <ref>` records an exact URL and work reference in the current rig's local catalog. References are `qitem:<id>` or `workflow:<id>` on the configured daemon. Linking requires a successful read of that item or workflow; inaccessible and missing work cannot be linked. `rig resource list --json` lists the catalog. `rig resource unlink <kind> <url> <ref>` removes the exact record even if the work has since disappeared or the daemon is unavailable. These commands do not change the referenced work or remote resource.
