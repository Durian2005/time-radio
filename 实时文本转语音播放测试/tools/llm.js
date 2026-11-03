#!/usr/bin/env node
/**
 * LLM 可插拔层
 * ------------
 * 为什么要有这一层：本期只有 TTS 账号，LLM 尚未开通。但「链路能不能跑通」和
 * 「文本是谁生成的」是两件独立的事 —— 对下游（调度器 → TTS → 播放器）来说，
 * 两者的接口完全一样：输入一句要求，约几秒后拿到一段文本。
 * 把它做成 provider 开关，链路就不会被 key 卡住；key 到手只改 .secrets.json。
 *
 * provider
 *   mock    —— 内置稿库随机取，延迟 2.5s（默认，没 key 也能跑）
 *   openai  —— POST {baseUrl}/chat/completions，兼容混元 / 百炼 / DeepSeek
 *
 * 用法
 *   node tools/llm.js                     生成 3 段，用默认年份
 *   node tools/llm.js --n=5 --year=1962
 *   node tools/llm.js --provider=mock --delay=500
 *
 * ⚠️ 内容边界（DECISIONS.md D-01 / D-05）
 *   大事件（政治历史）必须由 M3 提供台本、人工预审、固化音频，绝不由 LLM 现编。
 *   所以本文件只生成「小事件」——纯日常生活细节。
 *   mock 稿库和真实 prompt 都写死了同一组约束：不涉历史事件、不涉政治人物、
 *   不涉机构名称、不涉具体日期事件。改稿库时别越过这条线。
 */

const config = require('./config')

// ---------------------------------------------------------------------------
// mock 稿库：1960 年代城市日常生活，70-90 字，适合朗读。
// 刻意写成「器物 + 声音 + 动作」，不写任何能对上历史事件的句子。
// ---------------------------------------------------------------------------
const MOCK_POOL = [
  '傍晚五点多，弄堂口那家小铺子开始收拾摊子。木头柜台一块一块擦过去，抹布在搪瓷盆里拧了一把，水声很清脆。柜台上剩着半笸箩花生，壳上还带着一点潮气。有人提着一只铝壶来打热水，壶嘴冒着白气，一路走一路散，走到楼梯口就淡了。铺子的门板要一块一块上，上到最后一块，光就从缝里退出去。隔壁的收音机开着，声音透过薄薄的一层墙传过来，听不清说什么，只觉得有人一直在说话。天还没有全黑，路灯先亮了，亮得有点犹豫，闪了两下才稳住。有人在楼下喊孩子回家吃饭，喊了两声没人应，就自己上楼去了。这样的傍晚一天一天都是一样的，可谁也不觉得腻。铺子的灯是整条弄堂最后一盏亮的。关了门以后，掌柜的把账本翻一翻，用铅笔在最后一行画个圈，说明今天到这里为止了。',

  '秋天的风一起，窗台上那盆花就得往里挪一挪。花盆底下垫着一块旧瓷片，怕水把木头泡坏。晾在竹竿上的衣裳干得快，傍晚收的时候还带着太阳的味道，抱在怀里有点暖。街坊在楼下喊一声，说收衣裳了，要落雨了，声音穿过两层楼，传到耳朵里已经有点闷。于是各家都探出半个身子，一竿一竿往回收。收完了天还没落，就站在窗口看一会儿。风从北边过来，把窗帘吹得鼓起来，又落下去。楼下的树叶开始响，一阵密一阵疏。有人把窗子关上一半，留一条缝，说要下就下吧。夜里风果然大了些，玻璃轻轻地响。有人摸黑起来，把窗栓插紧，顺手碰了碰花盆还在不在原来的位置。',

  '夜里十点多，楼上那户人家还在踩缝纫机。嗒嗒嗒，一下快，一下又慢下来，中间停一小会儿，是有人在换线。缝纫机的声音有它自己的脾气，急了就发脆，慢的时候有点发闷。听着听着，人的眼皮就沉了，也不觉得吵，反倒像催眠。有时候声音忽然停住，隔了一会儿又起来，那是主人在比划尺寸，或者低头找一段线头。楼下的人也不催，翻个身接着睡。这样一台机器，一件衣裳，一个晚上，做出来的东西第二天就能穿上。天亮的时候，机器声没有了，屋子里安静得能听到自己的呼吸。桌上整整齐齐叠着一件新做的衣裳，领子还差一道边，扣子也还没钉。',

  '冬天的早上，屋子里最暖的地方是煤炉边上。铁皮壶坐在上面，水开了就轻轻地响，不响的时候是水还没开透。有人把两只手拢在壶边烘一烘，再伸回袖子里去，走两步，又回来。炉子上的铁圈烧得发红，把人的脸也照得发红。窗玻璃上结着一层薄薄的水汽，用手指划一下，外面就露出一小块清清楚楚的世界。街上的行人缩着脖子走得很快，只有卖早点的摊子还稳稳地摆在那里，蒸笼冒着白气，盖子上凝着一层水珠。有人买两个，捧在手里，一边走一边吃，走到单位门口正好吃完。到了夜里，炉子要封上。封之前添一铲煤，用铁钩子压得实一点，这样能一直烧到天亮。',

  '夏夜乘凉，竹床一张挨着一张摆到弄堂当中。蒲扇摇得慢，说话也慢。有人在讲很多年前的一件小事，讲到一半自己先笑了，也没人追问后来到底怎么样。小孩子在竹床之间跑来跑去，跑累了就趴下，趴下就睡着了。蚊子嗡嗡的，谁也不去赶，赶了还会来。头顶上的灯泡只有十五支光，照着一张张脸，都显得很柔和。有人端出一盆切好的西瓜，一片一片分过去，汁水滴在地上，很快就干了。夜一点点深下去，说话的声音越来越少，最后只剩下蒲扇摇动的声音，一下，又一下。半夜起了风，凉下来，人一个一个醒了，收了竹床回屋。天亮了，弄堂里又是干干净净的，好像昨夜什么也没发生过。',

  '买菜回来，篮子底垫着一层旧报纸。青菜上还带着露水，用一块旧布盖着，怕被风吹蔫。篮子里还有两条小鱼，用草绳穿着，尾巴偶尔动一下。上楼的时候一级一级慢慢走，走到三楼要歇一下，不是累，是很多年都这么走，成了习惯。楼梯间的窗户开着，能看见对面楼晾的被子。有人在楼上问，今天买的什么菜。回答的声音从楼下传上去，中间要停一停，因为要换气。到了家门口，先把篮子放在地上，掏钥匙，钥匙在口袋里摸了半天。门开的时候，屋子里的气味一下子涌出来，是昨天的饭香。菜洗了，切了，下锅的时候还带着一点水声。这声音一响，屋子里就有了活气。',

  '早上五点半，街上的水还没干。扫地的声音从很远的地方过来，一下一下，很有规矩，扫到哪里，声音就到哪里。扫帚是用竹枝扎的，扫过石板路会留下细细的痕迹，一会儿就被风吹散了。早班的人推着自行车出门，车铃响了一声，没人应，就自己走了。卖豆浆的摊子刚支起来，锅里的水还没开，冒着细细的白气。有人站在摊子前面等，两只手插在口袋里，脚在原地轻轻地跺。天一点一点亮起来，先是灰的，然后发蓝，最后东边有一道很淡的黄。街上的人渐渐多了，声音也多了，一天就这么开始了。到了七点，该走的都走了，该关的门也都关了。街上只剩下几个不着急的人，站在墙根底下晒太阳。',

  '屋里的钟走得很准，也走得很慢。整点的时候敲一下，声音不大，隔着一道门就听不太清。可家里人心里都有数，听不见也知道是几点，因为每天的这个时候，都在做同一件事。钟要上弦，一个礼拜一次，忘了就会停。停下来的时候，屋子里好像少了点什么，说不上来是什么，就是安静得不对劲。于是有人搬个凳子，站上去，打开玻璃门，把弦一圈一圈上好。钟摆重新动起来，那一下一下的声音回来，屋子才算完整。晚上关灯以后，这声音还在，一直响到天亮。这声音听了几十年，哪一天忽然没有了，反倒睡不着。所以钟一停，第二天一早就要修，一天都等不得。',

  '院子里只有一只水龙头，在一进门的墙根底下。天冷的时候要拿开水烫一下才转得动，烫完还得用手捂着。早上人多，要排队，谁先到谁先用，也没人争。洗完脸的水不倒掉，留着晚上洗脚。水龙头下面垫着两块砖，砖上长着一层青苔，踩上去滑。有人洗完衣服，把盆往墙边一放，水顺着地面流出去，流到门口就干了。夏天的时候，孩子们喜欢把脑袋伸到水龙头底下冲，冲完甩一甩，水珠溅得到处都是。有人喊一声，别闹了，水要钱。孩子就跑开了，过一会儿又回来。这只水龙头一年到头都在响，滴滴答答的，夜里听着像是下雨。',

  '街角那家理发店，只有一张椅子。椅背是铁的，坐上去凉，师傅会先垫一块布。镜子上有一道裂纹，用胶布从背后粘住了，照人的时候脸上会多出一道线。师傅五十来岁，话不多，剪之前先问一句，短一点还是留一点。问完就不再多说，低头干活。剪完用软毛刷把脖子上的碎头发扫下去，扫完了还要用手再摸一遍，摸到有渣子就再扫。店里有一台老式电扇，转起来会晃，晃到某个角度会响一下。夏天门口挂一条蓝布帘，风一吹就鼓起来。等的人坐在长凳上看报，报纸一个字一个字看，看完了再看一遍。剪一次两毛五，师傅把钱放进抽屉，抽屉里有一股铁锈味。走的时候他会说一句，下次再来。',

  '洗被单要挑天气。阴天洗了干不透，会有一股潮味。所以一大早就要看天，看见东边发白，就把被单抱出来泡上。大木盆里放水，撒一点碱，人光着脚进去踩，踩得水花四溅，裤脚都湿了。被单沉，拧的时候要两个人，一人抓一头，往相反的方向使劲，拧到再也拧不动才松手。拧完了抖开，搭在竹竿上，竹竿两头架在树杈和墙头之间。风一来，被单就鼓成一个很大的弧，阳光从后面透过来，能看见布的纹路，一道一道的。傍晚收的时候，被单是干的，抱在怀里有一股太阳晒过的味道。铺回床上，人要趴上去压一压，说这样睡得实。',

  '巷口的修鞋摊，一张小木凳，一个木箱，箱子上摆着锥子、线团、几块皮子。师傅一边干活一边和人说话，锥子穿过鞋底的时候，会发出一种闷闷的声音。谁家的鞋开了口，拿过来，师傅翻过来看一眼，说下午来拿，也不问价钱。下午来的时候，鞋已经缝好了，线脚密密的，比原来的还结实。有时候鞋底磨得太薄，师傅会加一层轮胎皮，照着鞋底的形状剪下来，用胶粘上，再用小钉子沿边钉一圈。钉的时候锤子敲一下，钉子进去一点，敲到跟皮面平了才停。最后拿起来在手里掂一掂，说，能再穿两年。人穿上走了，走出十几步还要回来看看鞋底。',

  '弹棉花的手艺人，一个冬天只来一两次。来的时候背着一张弓，弓上绷着一根弦，拿木槌一敲，弦就颤，棉花就松了。那声音很特别，嗡的一声，隔着两条巷子都听得见。弹过的棉花堆成一座小山，白白软软的，风一吹会飘起一点点。然后铺纱布，四个人各站一角，把纱布拉平，再整体翻过来，再拉一次。最后用一块圆木盘压实，一面压一面慢慢地转。一床新棉被就这么出来了，抱起来很轻，压在身上又很暖。晚上盖着，能闻到一股新棉花的味道，说不上香，就是干净。盖久了会压实，开春要再弹一次，弹完又能盖好几年。',

  '收音机坏了，要送到修理部去。修理部在街的拐角，一张柜台，柜台上摆着好多台收音机，有的拆开了一半，露出里面密密麻麻的零件。师傅戴着眼镜，用一把小起子这里碰一下，那里碰一下，碰完就皱着眉头想。有时候接上电试一下，喇叭里先是一阵沙沙，然后忽然有人说话，师傅就点点头，说好了。拿回去的时候，家里人围过来，把旋钮一点一点转过去，转到一个清楚的地方就停住。听的时候，谁说话都要小声一点，连走路都轻着。要是赶上天气不好，声音又会发虚，那就得再送一趟。修理部的人见了他都认得，说又是你那台。',

  '巷口来爆米花的时候，是最早被孩子知道的。那声音是一声闷响，像有人在很远的地方放了个炮。跑过去的时候，人已经围了一圈。炉子是一只黑黑的铁罐，架在小火炉上，转啊转，底下是红红的火。师傅隔一会儿看一眼表，觉得差不多了，就把罐子端下来，往一个麻袋口上一插，脚一踩，砰的一声。白气先冒出来，香味跟着出来，整个巷子都闻得到。爆好的米花装进一只大口袋，蓬蓬松松的，一毛钱一袋。孩子捧着往家走，一路上忍不住，先抓一把塞进嘴里，烫也不敢吐。走一路香一路，到家的时候口袋已经空了一半。',

  '换家具是件大事。旧的柜子要先搬出去，四个人抬，抬到门口得侧过来，不然怎么也出不去。柜子底下压出一片印子，地板那一块比别处浅，形状方方正正的。新的柜子是木头的，刚做好有一股漆味，要开着门放好几天才敢往里放东西。这几天家里人轮流去看，摸摸柜门，拉开抽屉试试顺不顺。抽屉底下垫一点蜡，拉起来就滑了，滑得有点过头。柜子摆好以后，墙上原先那块空出来的地方还留着旧颜色，深一点，像是个影子，过几个月才慢慢淡下去。那块墙谁也没想着去补，就让它那么空着，一空好几年。',
]

const SYSTEM_PROMPT = [
  '你是一台老式广播电台的撰稿人，为 1960 年代的中国城市生活写短篇广播稿。',
  '',
  '硬约束（违反任何一条即为不合格）：',
  '1. 只写日常生活细节：器物、声音、气味、街景、家务、季节、邻里往来。',
  '2. 不涉及任何历史事件、政治人物、机构名称、具体日期事件、政策、口号。',
  '3. 不使用任何时代标签词（如文革、大跃进、人民公社、下放等）。',
  '4. 每段 70-90 个汉字，口语化，可直接朗读。',
  '5. 不要标题、不要编号、不要引号包裹、不要解释。',
  '6. 句子要短，适合老年人收听，不要书面语长句。',
  '',
  '输出严格 JSON，格式：{"segments": ["第一段文本", "第二段文本"]}'
].join('\n')

function loadCfg() {
  const j = config.loadRaw()
  return (j && j.llm) || {}
}

function parseArgs(argv) {
  const out = { n: 3, year: 1962, provider: null, delay: null, quiet: false }
  for (const a of argv) {
    if (a === '--quiet') out.quiet = true
    else if (a.startsWith('--n=')) out.n = parseInt(a.slice(4), 10)
    else if (a.startsWith('--year=')) out.year = parseInt(a.slice(7), 10)
    else if (a.startsWith('--provider=')) out.provider = a.slice(11)
    else if (a.startsWith('--delay=')) out.delay = parseInt(a.slice(8), 10)
    else if (!a.startsWith('--')) out.year = parseInt(a, 10) || out.year
  }
  if (!Number.isFinite(out.n) || out.n <= 0) out.n = 3
  return out
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

// 发牌式取稿：一副牌发完再洗新的一副。
//
// 为什么不用「每次随机取 n 条」（2026-10-28 真机踩到）：
//   稿库 8 条 × live 段 8 个时，每次 reset 必然把这 8 条全取一遍，只是换了顺序。
//   后果有两个，都很要命：
//     1. 观众连着看两遍会发现「重新生成」其实什么都没变，只是顺序不同；
//     2. 全部命中 .tts-cache，synthMs 只有 0–6ms —— 真合成那条路永远跑不到，
//        等于「现场生成」这个演示点是假的。
//   发牌后 16 条稿分两轮，第二轮全是新文本，必然真正调 TTS（1.3–2.2 秒）。
let deck = []

function shuffleIdx(n) {
  const a = Array.from({ length: n }, (_, i) => i)
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const t = a[i]; a[i] = a[j]; a[j] = t
  }
  return a
}

function shuffledTake(n) {
  // 段数比稿库还多：只能重复，至少把顺序打散，别让两轮一模一样
  if (n >= MOCK_POOL.length) {
    const out = []
    while (out.length < n) {
      for (const i of shuffleIdx(MOCK_POOL.length)) out.push(MOCK_POOL[i])
    }
    return out.slice(0, n)
  }
  if (deck.length < n) deck = shuffleIdx(MOCK_POOL.length)
  return deck.splice(0, n).map(i => MOCK_POOL[i])
}

async function generateMock(opts) {
  const delay = opts.delay != null ? opts.delay : 2500
  const t0 = Date.now()
  // 真实模型的耗时随段数增长，这里也按段数加一点，避免演示时 mock 反而比真模型快
  await sleep(delay + (opts.n - 1) * 120)
  const texts = shuffledTake(opts.n)
  return {
    provider: 'mock',
    ms: Date.now() - t0,
    texts,
    note: 'mock：稿库随机取，不是真模型生成'
  }
}

async function generateOpenAI(cfg, opts) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('llm.baseUrl 为空（provider=openai 时必须填）')
  if (!cfg.apiKey) throw new Error('llm.apiKey 为空')
  const model = cfg.model || 'hunyuan-lite'

  const user = [
    `年代：${opts.year} 年。`,
    `请写 ${opts.n} 段独立的广播稿，每段之间不要有承接关系，可以按听众随时可能切走的顺序排列。`,
    `再强调一次：不要出现任何历史事件、政治人物、机构、政策、口号。只写生活细节。`
  ].join('\n')

  const t0 = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15000)

  let res
  try {
    res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: user }
        ],
        temperature: 0.9,
        max_tokens: 1200
      }),
      signal: ctrl.signal
    })
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`LLM HTTP ${res.status} ${body.slice(0, 200)}`)
  }

  const j = await res.json()
  const raw = j && j.choices && j.choices[0] && j.choices[0].message
    ? j.choices[0].message.content
    : ''
  if (!raw) throw new Error('LLM 返回里没有 content')

  const texts = extractSegments(raw, opts.n)
  if (!texts.length) throw new Error('LLM 返回解析不出段落：' + String(raw).slice(0, 200))

  return {
    provider: 'openai',
    model,
    ms: Date.now() - t0,
    texts,
    usage: j.usage || null
  }
}

/**
 * 从模型返回里抠出段落数组。
 * 模型经常把 JSON 包在 ```json 围栏里，或者干脆不按格式来 ——
 * 所以先试 JSON，失败就退化成按空行/换行切，再失败按句号切。
 * 宁可拿到"格式不完美但能读"的文本，也不要因为解析失败让整条链停掉。
 */
function extractSegments(raw, n) {
  let s = String(raw).trim()

  // 去围栏
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()

  // 直接是数组
  const tryParse = (t) => {
    try { return JSON.parse(t) } catch (e) { return null }
  }

  let obj = tryParse(s)
  if (!obj) {
    // 从第一个 { 到最后一个 }（模型爱在前后加话）
    const a = s.indexOf('{'), b = s.lastIndexOf('}')
    if (a >= 0 && b > a) obj = tryParse(s.slice(a, b + 1))
  }
  if (!obj) {
    const a = s.indexOf('['), b = s.lastIndexOf(']')
    if (a >= 0 && b > a) obj = tryParse(s.slice(a, b + 1))
  }

  let list = null
  if (Array.isArray(obj)) list = obj
  else if (obj && Array.isArray(obj.segments)) list = obj.segments
  else if (obj && Array.isArray(obj.texts)) list = obj.texts

  if (!list) {
    list = s.split(/\n{2,}|\n/).map(x => x.trim()).filter(Boolean)
  }

  list = list
    .map(x => (typeof x === 'string' ? x : (x && (x.text || x.content)) || ''))
    .map(x => x.replace(/^\s*[-*\d.、)）]+\s*/, ''))   // 去掉模型自作主张加的编号
    .map(x => x.replace(/^["'「『]|["'」』]$/g, '').trim())
    .filter(x => x.length >= 20)                        // 太短的丢掉（多半是标题或废话）

  if (list.length > n) list = list.slice(0, n)
  return list
}

/**
 * 统一入口。provider 优先级：显式参数 > .secrets.json > 有 key 就用 openai > mock
 */
async function generate(opts = {}) {
  const o = { n: 3, year: 1962, delay: null, provider: null, ...opts }
  const cfg = loadCfg()
  let provider = o.provider || cfg.provider || ''
  if (!provider) provider = (cfg.apiKey && cfg.baseUrl) ? 'openai' : 'mock'
  if (provider === 'openai' && (!cfg.apiKey || !cfg.baseUrl)) {
    // 配了 openai 但没填全 —— 退回 mock，并明确告知，不要静默变成空文本
    const r = await generateMock(o)
    r.note = '配置了 openai 但 apiKey/baseUrl 不全，已退回 mock'
    return r
  }
  return provider === 'openai' ? generateOpenAI(cfg, o) : generateMock(o)
}

module.exports = { generate, extractSegments, MOCK_POOL, loadCfg, SYSTEM_PROMPT }

// ---------------------------------------------------------------------------
// 命令行自测
// ---------------------------------------------------------------------------
if (require.main === module) {
  const o = parseArgs(process.argv.slice(2))
  generate(o).then(r => {
    console.log(`provider=${r.provider}${r.model ? ' model=' + r.model : ''} 耗时 ${r.ms}ms 段数 ${r.texts.length}`)
    if (r.note) console.log('  ⚠ ' + r.note)
    if (r.usage) console.log('  usage ' + JSON.stringify(r.usage))
    r.texts.forEach((t, i) => {
      console.log('')
      console.log(`  [${i + 1}] ${t.length} 字`)
      console.log('      ' + t)
    })
    // 粗估时长：实测语速 -10% 约 4.5 字/秒
    const total = r.texts.reduce((a, t) => a + t.length, 0)
    console.log('')
    console.log(`  合计 ${total} 字，粗估音频 ${(total / 4.5).toFixed(1)} 秒`)
  }).catch(e => {
    console.error('失败：' + e.message)
    process.exit(1)
  })
}
