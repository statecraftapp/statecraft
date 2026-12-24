import React from 'react'
import ReactDOM from 'react-dom/client'
import { UiRoot } from '../../../src/ui/Root/Root'
import './styles.css'
import { App } from './App'

// On this Mac the window loads the local stack's editor as remote content
// (issue #221), and this bundle is the splash / offline shell shown while it
// starts. On a team server the window stays here (see App.tsx). Both share the
// Chalk/Iron src/ui component library with the editor.
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <UiRoot>
      <App />
    </UiRoot>
  </React.StrictMode>,
)
