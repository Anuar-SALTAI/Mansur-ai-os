import { memo } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export default memo(function ReplyMarkdown({ text }: { text: string }) {
  return (
    <div className="mansur-markdown">
      <Markdown skipHtml disallowedElements={['a', 'img', 'input']} unwrapDisallowed remarkPlugins={[remarkGfm]}>
        {text}
      </Markdown>
    </div>
  )
})
