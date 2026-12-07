/* 统一圆角卡片弹层（CardModal）—— 轻编辑族（模型 / 向量 / 知识库 / MCP / 技能 /
    个人中心）的居中弹出形态，取代旧右侧滑入 Drawer；重交互工作台（知识库文档
    管理、会话工作区）保留宽幅 Drawer / 页内分栏，构成「轻卡居中、重台侧滑」
    的弹层分工。API 对齐 Drawer 习惯（onClose / extra / footer），调用侧换标签
    即可平移；流体玻璃成像配方（index.css .card-modal 段）与 .kb-ev-modal
    （证据 viewer）同源：大圆角 + 深度取景 + rim 高光 + 双层柔影。 */
import { Flex, Modal } from 'antd'
import type { ReactNode } from 'react'

export interface CardModalProps {
  title: ReactNode
  open: boolean
  onClose: () => void
  /** 卡片宽度（px）：轻表单族默认 520（单列不换行） */
  width?: number
  /** 头部右侧动作区（Drawer extra 语义平移，如「测试连接」按钮） */
  extra?: ReactNode
  /** 底部按钮区；传 null 隐藏（各页自带取消/保存按钮组） */
  footer?: ReactNode
  /** 关闭即销毁内部表单态（默认 true：编辑弹层不跨开合残留草稿） */
  destroyOnClose?: boolean
  children: ReactNode
}

export function CardModal({
  title,
  open,
  onClose,
  width = 520,
  extra,
  footer,
  destroyOnClose = true,
  children,
}: CardModalProps): ReactNode {
  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={width}
      footer={footer ?? null}
      destroyOnClose={destroyOnClose}
      centered
      rootClassName="card-modal-root"
      className="card-modal"
      title={
        extra ? (
          // paddingRight 让位右上角关闭钮（extra 与 X 不同带重叠）
          <Flex align="center" justify="space-between" style={{ paddingRight: 40 }}>
            <span>{title}</span>
            {extra}
          </Flex>
        ) : (
          title
        )
      }
    >
      {children}
    </Modal>
  )
}
