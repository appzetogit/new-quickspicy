import AppRoutes from './routes'
import OldAppUpdateGate from './OldAppUpdateGate'

function App() {
  return (
    <OldAppUpdateGate>
      <AppRoutes />
    </OldAppUpdateGate>
  )
}

export default App
