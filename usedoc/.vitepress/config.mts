import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'Infinite Canvas',
  titleTemplate: ':title - Infinite Canvas 使用手册',
  description: '零基础上手无限画布、AI 生图与 AI 视频创作平台',
  cleanUrls: true,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/logo.svg' }],
  ],
  themeConfig: {
    logo: '/logo.svg',
    siteTitle: 'Infinite Canvas 使用手册',
    nav: [
      { text: '首页', link: '/' },
      { text: '快速上手', link: '/guide/getting-started' },
      { text: '无限画布', link: '/guide/canvas' },
      { text: 'AI 生图与视频', link: '/guide/studios' },
      { text: '个人中心', link: '/guide/console' },
      { text: '常见问题', link: '/guide/faq' },
    ],
    sidebar: [
      {
        text: '快速上手',
        items: [
          { text: '快速开始与界面总览', link: '/guide/getting-started' },
        ],
      },
      {
        text: '核心创作',
        items: [
          { text: '无限画布教程', link: '/guide/canvas' },
          { text: 'AI 生图与视频创作', link: '/guide/studios' },
          { text: '提示词中心、我的资产与生成成果', link: '/guide/prompts-assets' },
        ],
      },
      {
        text: '个人中心',
        items: [
          { text: '积分钱包、邀请返利与云端存储', link: '/guide/console' },
          { text: '常见问题 FAQ', link: '/guide/faq' },
        ],
      },
    ],
    search: {
      provider: 'local',
      options: {
        translations: {
          button: {
            buttonText: '搜索文档',
            buttonAriaLabel: '搜索文档',
          },
          modal: {
            noResultsText: '没有找到相关内容',
            resetButtonTitle: '清除搜索条件',
            footer: {
              selectText: '选择',
              navigateText: '切换',
              closeText: '关闭',
            },
          },
        },
      },
    },
    outline: {
      level: [2, 3],
      label: '本页目录',
    },
    docFooter: {
      prev: '上一篇',
      next: '下一篇',
    },
    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '目录导航',
    darkModeSwitchLabel: '外观主题',
    lightModeSwitchTitle: '切换到浅色模式',
    darkModeSwitchTitle: '切换到深色模式',
    notFound: {
      title: '页面未找到',
      quote: '你访问的文档页面可能已移动或不存在，可以返回首页重新浏览。',
      linkLabel: '返回首页',
      linkText: '回到使用手册首页',
    },
  },
})
