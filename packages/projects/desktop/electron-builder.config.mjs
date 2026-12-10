// electron-builder configuration for the OMA Projects desktop app.
// `npm run build` must run first: signing decisions come from dist/signing.js.
import fs, { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Arch } from 'electron-builder'
import gracefulFs from 'graceful-fs'
import { signingPlan } from './dist/signing.js'

// Before it signs, electron-builder's signer (@electron/osx-sign) looks for the
// files to sign by opening every file in the app at once, with no limit on how
// many are open. The DSH runtime alone has about 21,000 files, so the walk runs
// past the open-file limit (256 on CI runners) and fails with EMFILE.
// graceful-fs makes `fs` queue an open that hits the limit and retry it when
// another file closes. electron-builder loads the signer only when it signs,
// after this file, so the signer gets the patched `fs`. If a later version
// loads it earlier, the pull request dmg build fails with EMFILE again.
gracefulFs.gracefulify(fs)

const plan = signingPlan(process.env)
for (const note of plan.notes) console.log(`signing: ${note}`)

// Release builds pass the version from the tag; development builds stay 0.0.0.
const version = process.env.OMA_DESKTOP_VERSION

/** @type {import('electron-builder').Configuration} */
export default {
  appId: 'com.open-multi-agent.projects',
  productName: 'OMA Projects',
  copyright: 'Copyright © 2026 OMA Projects authors',
  directories: { output: 'out', buildResources: 'build' },
  files: ['package.json', 'dist/**/*.js', 'dist/**/*.cjs'],
  // The service runs from outside the asar archive, as plain files Node can
  // load: stage/service becomes Resources/service. The source is stage/, not
  // stage/service, because electron-builder always drops a node_modules folder
  // at the top of an extraResources source.
  extraResources: [
    { from: 'stage', to: '.', filter: ['service/**/*'] },
    // The DSH runtime `npm run stage` installed for this build's architecture
    // becomes Resources/service/dsh-runtime. Its node_modules sits one level
    // down, so electron-builder keeps it.
    { from: 'stage/dsh-${arch}', to: 'service', filter: ['dsh-runtime/**/*'] },
  ],
  // A build whose architecture was not staged would ship without DSH, or with
  // the other architecture's native parts; fail it here instead.
  afterPack: async (context) => {
    const arch = Arch[context.arch]
    const other = arch === 'arm64' ? 'x64' : 'arm64'
    const resources = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources', 'service')
    const modules = join(resources, 'dsh-runtime', 'node_modules')
    for (const required of [join(resources, 'dsh-plugin', 'index.js'), join(modules, '@deepseek-ai', 'dsh-sdk-client', 'package.json'), join(modules, `node-addon-require-builtin-darwin-${arch}`)]) {
      if (!existsSync(required)) throw new Error(`The ${arch} app has no ${required}. Run npm run stage with OMA_STAGE_ARCHS including ${arch}.`)
    }
    if (existsSync(join(modules, `node-addon-require-builtin-darwin-${other}`))) throw new Error(`The ${arch} app carries DSH's ${other} native parts.`)
    // `npm run stage` removes the runtime's source maps and type declarations; a runtime staged another way still has them.
    if (existsSync(join(modules, '@deepseek-ai', 'dsh-sdk-client', 'lib', 'types', 'index.d.ts'))) throw new Error(`The ${arch} app carries DSH's type declarations. Stage the runtime with npm run stage.`)
  },
  asar: true,
  electronLanguages: ['en', 'zh_CN'],
  extraMetadata: version ? { version } : undefined,
  artifactName: 'OMA-Projects-${version}-${os}-${arch}.${ext}',
  publish: null,
  mac: {
    category: 'public.app-category.developer-tools',
    // The app is built for Apple silicon only.
    target: [{ target: 'dmg', arch: ['arm64'] }],
    // Without a Developer ID certificate the app is signed ad hoc, which Apple
    // silicon needs before it runs the app at all.
    identity: plan.sign ? undefined : '-',
    hardenedRuntime: plan.sign,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    notarize: plan.notarize,
    gatekeeperAssess: false,
  },
  dmg: { writeUpdateInfo: false },
}
