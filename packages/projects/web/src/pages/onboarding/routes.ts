import type { PageRoute } from '@/app/routes'
import { Onboarding } from './Onboarding'

export const ONBOARDING_PATH = '/welcome'

export const routes: readonly PageRoute[] = [{ path: ONBOARDING_PATH, component: Onboarding, layout: 'bare' }]
