import { mount } from 'svelte'
import '@fontsource-variable/manrope'
import '@fontsource-variable/jetbrains-mono'
import './app.css'
import App from './App.svelte'

// signInAgain() lands here after the login proxy; the app itself lives at /.
if (location.pathname === '/signin') history.replaceState(null, '', '/')

const app = mount(App, {
  target: document.getElementById('app')!,
})

export default app
