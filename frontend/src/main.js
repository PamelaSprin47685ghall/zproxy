import 'framework7/css/bundle'
import './app.css'
import './components/routing.css'
import { mount } from 'svelte'
import App from './App.svelte'

// One unified public shell serves both usage statistics (/ and /reports) and
// routing observability (/routing) without page reloads or login walls.
const target = document.getElementById('app')
target.replaceChildren()
const initialPage = document.body.dataset.page === 'routing' || window.location.pathname === '/routing'
  ? 'routing'
  : 'stats'
mount(App, { target, props: { initialPage } })
