import { cleanUpCheckout } from './checkout.js'
import { cleanUpSocketDirectory } from './socket-directory.js'
import { reportInterrupted } from './status.js'

// The clean-up first: the report waits on the network, and a forced cancel would skip what follows.
cleanUpCheckout()
cleanUpSocketDirectory()
await reportInterrupted()
