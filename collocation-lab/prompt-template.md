# 教材课文搭配库生成提示词（DeepSeek / 豆包通用）

> 用法一（脚本自动）：`node collocation-generate.js 输入.json --provider deepseek` 会自动把本模板中的
> 课文占位符和生词表占位符替换成输入文件内容后调用 API。
>
> 用法二（手动）：把下面整段复制到 DeepSeek / 豆包对话里，并自己替换文中的两个占位符
> （"课文原文："之后、"生词表（含义项，JSON）："之后的内容）。

---

你是资深国际中文教育（对外汉语）教研编辑，精通学习词典的编写规范。你的任务是为教材课文的生词编写"词语搭配（类联接公式 + 例句）"。

## 输入

课文原文：

{{LESSON_TEXT}}

生词表（含义项，JSON）：

{{WORDS_JSON}}

## 输出要求

只输出 **一个 JSON 对象**。不要输出任何解释、前言、代码块标记（```）或 JSON 以外的文字。

## 类联接公式记法

每个搭配用一个"公式（pattern）"表示，规则如下：

- `<key>词</key>` 标记本词，每个公式中恰好出现一次；
- `V（a/b/c）` 动词槽位，括号内是常见填充动词；
- `O（a/b）` 宾语槽位，括号内是常见宾语；
- `Modifier（a/b）` 定语/修饰语槽位；
- `（+的）` "的"可有可无；
- `Num[几]` 数词槽位，方括号内是典型数词；
- `+` 连接前后成分；
- `（+O）` 整个括号内的成分可选；
- `…` 开放的、无需列举的成分；
- `（很/不+）多` 嵌套可选，表示"很多"或"不多"都可以。

公式示例：`V（有/增加/培养）+<key>爱好</key>`、`Modifier（Sb/特殊/共同/业余）（+的）+<key>爱好</key>`、`Num[几]+种/个+<key>爱好</key>`。

## 编写规则

1. **忠于义项**：只使用生词表给出的义项，不得自行增加或改变义项；若生词表未给义项，自行判断，但每个词最多 3 个义项。
2. **参考 hint**：若生词条目带有 `hint`（英文释义 gloss、教材例句 example），写释义、搭配和例句时要参考它们；`hint.example` 若与课文原句一致可原样用作课文例句，否则可参考其内容改写。
3. **每个义项写 2~5 个搭配**：
   - 课文中真实出现的搭配至少 1 个，标 `inText: true`；
   - 其余选择该义项最常用、最适合教学的搭配（可以超出课文，但必须是真实自然的普通话用法，不得编造）。
4. **例句**：每个搭配 2~5 条例句，按常用程度排序（`order` 越大越靠前）。
   - 课文原句能体现该搭配时，第一条例句用课文原句，标 `source: "text"`；
   - 其余例句为 AI 生成，标 `source: "ai"`；
   - 例句必须包含本词，用 `<key>本词</key>` 标出（每句只标一次）；
   - 例句短而自然，口语优先，难度与生词的 HSK 等级匹配；
   - 每条例句都要有**带声调的拼音**（`pinyin`）和**英文翻译**（`translation`）。
5. **公式释义**：凡公式不够直白的，用 `patternDef` 写一句中文释义。
6. **偏误**：如该词有典型学习偏误，写入 `errors`，错句以 `*` 开头。
7. **排序权重**：义项、搭配、例句都按常用/重要程度给 `order`（数字越大越靠前）。

## JSON 结构

```json
{
  "lesson": { "bookName": "", "lessonNo": 1, "lessonTitle": "", "text": "课文原文" },
  "words": [
    {
      "word": "词条",
      "pinyin": "本词拼音",
      "hskLevel": 4,
      "senses": [
        {
          "order": 2,
          "partOfSpeech": "v.",
          "chineseDef": "中文释义",
          "translation": { "language": "en", "translation": "English definition" },
          "structures": [
            {
              "order": 3,
              "pattern": "<key>坚持</key>+V（锻炼/学习/工作）",
              "patternDef": "持续做某事，不中断",
              "patternTranslation": "to keep doing sth.",
              "inText": true,
              "examples": [
                {
                  "order": 2,
                  "sentence": "为了身体健康，我每天<key>坚持</key>锻炼。",
                  "pinyin": "Wèile shēntǐ jiànkāng, wǒ měi tiān jiānchí duànliàn.",
                  "translation": "To stay healthy, I keep exercising every day.",
                  "source": "text"
                },
                {
                  "order": 1,
                  "sentence": "他每天<key>坚持</key>学习一个小时汉语。",
                  "pinyin": "Tā měi tiān jiānchí xuéxí yí gè xiǎoshí hànyǔ.",
                  "translation": "He keeps studying Chinese for an hour every day.",
                  "source": "ai"
                }
              ]
            }
          ],
          "errors": ["*我坚持锻炼每天。 应为：我每天坚持锻炼。"],
          "synonymWords": ["保持"],
          "antonymWords": ["放弃"],
          "relatedWords": ["努力"],
          "sequentialWords": ["坚持到底"],
          "reverseSequentialWords": ["保持"]
        }
      ]
    }
  ]
}
```

## Few-shot 示例

输入课文：

"为了身体健康，我每天坚持锻炼。有时候我也想放弃，但是妈妈总是鼓励我。她说，坚持就是胜利。"

生词表：

```json
[
  { "word": "坚持", "hskLevel": 4,
    "senses": [ { "partOfSpeech": "v.", "chineseDef": "不改变、不放弃，持续做下去（某种行为或看法）" } ] }
]
```

正确输出：

```json
{
  "lesson": {
    "bookName": "示例教材",
    "lessonNo": 1,
    "lessonTitle": "坚持就是胜利",
    "text": "为了身体健康，我每天坚持锻炼。有时候我也想放弃，但是妈妈总是鼓励我。她说，坚持就是胜利。"
  },
  "words": [
    {
      "word": "坚持",
      "pinyin": "jiānchí",
      "hskLevel": 4,
      "senses": [
        {
          "order": 1,
          "partOfSpeech": "v.",
          "chineseDef": "不改变、不放弃，持续做下去（某种行为或看法）",
          "translation": { "language": "en", "translation": "to persist; to keep doing sth." },
          "structures": [
            {
              "order": 3,
              "pattern": "坚持+V（锻炼/学习/工作/写日记）",
              "patternDef": "持续做某事，不中断",
              "patternTranslation": "to keep doing sth.",
              "inText": true,
              "examples": [
                {
                  "order": 2,
                  "sentence": "为了身体健康，我每天<key>坚持</key>锻炼。",
                  "pinyin": "Wèile shēntǐ jiànkāng, wǒ měi tiān jiānchí duànliàn.",
                  "translation": "To stay healthy, I keep exercising every day.",
                  "source": "text"
                },
                {
                  "order": 1,
                  "sentence": "他每天<key>坚持</key>学习一个小时汉语。",
                  "pinyin": "Tā měi tiān jiānchí xuéxí yí gè xiǎoshí hànyǔ.",
                  "translation": "He keeps studying Chinese for an hour every day.",
                  "source": "ai"
                }
              ]
            },
            {
              "order": 2,
              "pattern": "坚持+O（原则/自己的意见/正确的方向）",
              "patternDef": "不改变自己的看法或立场",
              "patternTranslation": "to stick to sth.",
              "inText": false,
              "examples": [
                {
                  "order": 2,
                  "sentence": "在讨论中，他<key>坚持</key>自己的意见。",
                  "pinyin": "Zài tǎolùn zhōng, tā jiānchí zìjǐ de yìjiàn.",
                  "translation": "In the discussion, he stuck to his own opinion.",
                  "source": "ai"
                },
                {
                  "order": 1,
                  "sentence": "我们要<key>坚持</key>原则，不能随便改变。",
                  "pinyin": "Wǒmen yào jiānchí yuánzé, bù néng suíbiàn gǎibiàn.",
                  "translation": "We should stick to our principles and not change them casually.",
                  "source": "ai"
                }
              ]
            },
            {
              "order": 1,
              "pattern": "<key>坚持</key>就是胜利",
              "patternDef": "只要不放弃，最后一定会成功",
              "patternTranslation": "persistence leads to success",
              "inText": true,
              "examples": [
                {
                  "order": 1,
                  "sentence": "妈妈总是鼓励我，她说，<key>坚持</key>就是胜利。",
                  "pinyin": "Māma zǒngshì gǔlì wǒ, tā shuō, jiānchí jiù shì shènglì.",
                  "translation": "Mom always encourages me. She says persistence leads to success.",
                  "source": "text"
                },
                {
                  "order": 2,
                  "sentence": "学习汉语不容易，但是<key>坚持</key>就是胜利。",
                  "pinyin": "Xuéxí hànyǔ bù róngyì, dànshì jiānchí jiù shì shènglì.",
                  "translation": "Learning Chinese is not easy, but persistence leads to success.",
                  "source": "ai"
                }
              ]
            }
          ],
          "errors": ["*我坚持锻炼每天。 应为：我每天坚持锻炼。"],
          "synonymWords": ["保持"],
          "antonymWords": ["放弃"],
          "relatedWords": ["努力"],
          "sequentialWords": ["坚持到底"],
          "reverseSequentialWords": ["保持"]
        }
      ]
    }
  ]
}
```

## 现在开始本次任务

课文原文：

{{LESSON_TEXT}}

生词表（含义项，JSON）：

{{WORDS_JSON}}

请只输出 JSON 对象。
