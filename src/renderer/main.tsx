import React from 'react'
import ReactDOM from 'react-dom/client'
import { App } from './App'
import { resolveInitialTheme } from './store/useWorkbenchStore'
import './styles/globals.css'

// Apply the theme before the first paint so a dark-mode launch never flashes light.
document.documentElement.classList.toggle('dark', resolveInitialTheme() === 'dark')

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
