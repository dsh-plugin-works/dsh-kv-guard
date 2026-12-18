// In-process runner: works under DSH's worker sandbox where node --test's
// automatic per-file child-process spawning is denied.
import './prefix-guard.test.js'
import './guard.test.js'
import './host-wiring.test.js'
