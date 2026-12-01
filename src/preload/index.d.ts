import type { agentHubApi } from './index'

declare global {
  interface Window {
    agentHub: typeof agentHubApi
  }
}
