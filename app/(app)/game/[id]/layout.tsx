import { GameView } from '@/components/GameView'

/** Every page of one game shares its data and its trading account, so moving between them keeps both. */
export default async function Layout({ params, children }: { params: Promise<{ id: string }>; children: React.ReactNode }) {
  const { id } = await params
  return <GameView id={id}>{children}</GameView>
}
