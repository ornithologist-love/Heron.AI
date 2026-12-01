import type { ConversationViewsProps } from '@deepseek-ai/dsh-client-ui-conversation/client'

export const SIDECHAT_CONVERSATION = 'better-sidebar.sidechat.conversation'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    [SIDECHAT_CONVERSATION]: { kind: 'single'; scope: 'session' }
  }
}

function SidechatChatView({ renderSlot, hideInheritedSeed }: ConversationViewsProps & { hideInheritedSeed?: boolean }) {
  const props = { view: 'chat', hideInheritedSeed } as const
  return renderSlot('conversation.session', props)
}

export function SidechatConversation({
  sessionId, useSession, useConversation, useSessions, renderFactorySlot,
}: Pick<ConversationViewsProps, 'sessionId' | 'useSession' | 'useConversation' | 'useSessions' | 'renderFactorySlot'>) {
  const session = useSession(value => value)
  const hasActiveTargets = useConversation(value => value.activeTargets.size > 0)
  const summaryBlank = useSessions(state => state.byId[sessionId]?.blank)
  const blank = !hasActiveTargets && !session.running && !session.promptAttempted
    && (session.blank || session.awaitingFirstTurn)
  const hero = blank && (session.openState === 'open' || summaryBlank === true)
  const phase = blank && session.openState === 'loading' && !hero ? 'settling' : hero ? 'hero' : 'active'
  const props = { variant: 'embedded', phase, hero, hideInheritedSeed: true } as const
  return renderFactorySlot('conversation.content', props, { slots: { views: SidechatChatView } })
}
