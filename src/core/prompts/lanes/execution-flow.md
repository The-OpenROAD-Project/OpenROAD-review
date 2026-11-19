**Does the change break the flow of the larger program around it?**

- Who calls the changed code, and in what order? Follow the call chain up to the command (Tcl or Python entry point) and check that the state the changed code relies on is set up on every path that reaches it.
- What runs after it? Check that later stages still get the state, ordering and invariants they rely on (callbacks, incremental updates, caches that downstream code reads).
- Error paths: what happens when the changed code fails halfway? Is the program left in a consistent state, or does a later step use a half-updated structure?
- Re-entrancy and repetition: is the command safe to run twice, or after another command has changed the design?
- Loops and recursion: termination, and work that grows with design size (a scan over all instances inside a per-net loop).
