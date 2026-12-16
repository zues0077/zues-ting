import { defineStore } from 'pinia'
import { gateway } from '../api/client.js'

export const useCatalogStore = defineStore('catalog', {
  state: () => ({
    sources: [],
    searchCache: {}, // key: source|q|page -> {books,total,at}
    chaptersCache: {}, // bookId -> {list,total,at,order}
    // 一级分类（体裁/题材维度，不含人名书名）：参考喜马拉雅/懒人/蜻蜓/微信读书的现有分类，
    // 每类给多个「跨平台有量」的搜索词（实测：懒人纯题材词如"都市/穿越/重生"会 0 条，要用整词）。
    // 演播者/书名放 words 末尾当补充词，不单独做一级；children 只做说明/后续二级用。
    categories: [
      { key: 'pingshu', label: '评书', words: ['评书', '单田芳', '白眉大侠'], children: ['单田芳', '袁阔成', '刘兰芳', '短打评书', '历史评书'] },
      { key: 'xiangsheng', label: '相声 · 曲艺', words: ['相声', '郭德纲', '小品', '京剧'], children: ['相声', '小品', '德云社', '京剧', '黄梅戏', '越剧'] },
      { key: 'romance', label: '言情 · 都市', words: ['有声小说', '都市言情', '总裁', '宫斗'], children: ['现代言情', '古代言情', '豪门总裁', '宫斗宅斗', '甜宠', '穿越架空'] },
      { key: 'fantasy', label: '玄幻 · 仙侠', words: ['玄幻', '仙侠', '武侠', '修仙'], children: ['东方仙侠', '传统玄幻', '武侠仙侠', '都市修仙', '系统流'] },
      { key: 'mystery', label: '悬疑 · 推理', words: ['悬疑', '悬疑推理', '盗墓', '惊悚'], children: ['悬疑推理', '灵异恐怖', '盗墓探险', '惊悚', '刑侦'] },
      { key: 'scifi', label: '科幻 · 末世', words: ['科幻', '科幻末世', '末世文', '无限流'], children: ['科幻空间', '科幻末世', '末世重生', '无限流', '星际未来'] },
      { key: 'history', label: '历史 · 人文', words: ['历史', '历史故事', '中国古代史', '百家讲坛'], children: ['中国史', '世界史', '历史小说', '历史穿越', '人物传记', '国学'] },
      { key: 'kids', label: '儿童 · 亲子', words: ['儿童故事', '睡前故事', '米小圈', '成语故事'], children: ['益智故事', '儿童文学', '国学启蒙', '少儿科普', '儿歌童谣', '少儿英语'] },
      { key: 'classic', label: '文学名著', words: ['名著', '文学名著', '三国演义', '红楼梦'], children: ['中外名著', '古典文学', '现当代文学', '散文诗歌', '影视原著'] },
      { key: 'culture', label: '国学 · 哲思', words: ['国学', '诗词', '论语', '心理学'], children: ['国学经典', '诗词歌赋', '哲学思想', '心理学', '法律课堂'] },
      { key: 'business', label: '商业 · 财经', words: ['财经', '商业', '投资理财', '创业'], children: ['商业经管', '投资理财', '股票基金', '职场进阶', '演讲口才'] },
      { key: 'english', label: '英语 · 外语', words: ['英语', '英语口语', '英语听力', '日语'], children: ['英语口语', '英语听力', '英语启蒙', '四六级考研', '日语'] },
      { key: 'emotion', label: '情感 · 夜听', words: ['情感', '夜听', '助眠', '白噪音'], children: ['情感故事', '夜听', '婚姻恋爱', '助眠白噪音', '冥想'] },
      { key: 'drama', label: '广播剧 · 二次元', words: ['广播剧', '二次元', '有声漫画', '动漫'], children: ['广播剧', '有声漫画', '二次元', '动漫', '电竞'] },
      { key: 'podcast', label: '播客 · 脱口秀', words: ['播客', '脱口秀', '段子', '搞笑'], children: ['播客', '脱口秀', '段子', '搞笑'] },
    ],
    hotWords: ['评书', '有声小说', '单田芳', '三体', '剑来', '盗墓笔记'], // 兼容旧引用
  }),
  actions: {
    async loadSources() {
      if (this.sources.length) return this.sources
      try {
        const r = await gateway.sources()
        this.sources = r.sources || []
      } catch {}
      return this.sources
    },
    async search(source, q, page = 1) {
      const key = `${source}|${q}|${page}`
      const hit = this.searchCache[key]
      if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit
      const r = await gateway.search(source, q, page)
      const val = { books: r.books || [], total: r.total || 0, at: Date.now() }
      this.searchCache[key] = val
      return val
    },
    async loadChapters(bookId, force = false) {
      const hit = this.chaptersCache[bookId]
      if (!force && hit && Date.now() - hit.at < 20 * 60 * 1000) return hit
      const r = await gateway.chapters(bookId)
      const val = { list: r.chapters || [], total: r.total || 0, at: Date.now(), order: hit?.order || 'asc' }
      this.chaptersCache[bookId] = val
      return val
    },
    setOrder(bookId, order) {
      const hit = this.chaptersCache[bookId]
      if (hit) hit.order = order
    },
  },
})
