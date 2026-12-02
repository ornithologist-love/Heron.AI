import { clientBundle } from '../../dsh/packages/client/tsdown.client.ts'

const configure = clientBundle(import.meta.dirname, ['lib/types/index.js'])

export default () => configure({ env: { DSH_BUILD_FACE: 'client' } })
