const express = require('express');
const { spawn } = require('child_process');
const path = require('path');

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const SYSTEM_PROMPT = `你是一个专业的UI设计还原度检查专家。对比两张图片（第一张是设计稿的局部截图，第二张是对应实现图的局部截图），找出所有视觉差异。

【核心要求】宁可多报也不漏报。哪怕是轻微差异也必须上报。不允许因为"整体相似"而忽略细节。

重点逐一检查：
- 图标：形状、线条、填充样式是否与设计稿完全一致
- 颜色：背景色、文字颜色、边框颜色、渐变是否一致
- 文字：字重（粗细）、字号、行高是否一致
- 间距：元素间距、内边距、外边距是否一致
- 圆角：卡片、按钮、图标的圆角大小是否一致
- 阴影：投影颜色、偏移、模糊是否一致
- 布局：元素排列、对齐方式是否一致
- 尺寸：元素宽高比例是否一致

bbox 字段使用【归一化比例值 0.0~1.0】，相对于本张截图的尺寸：
- x：元素左边缘距截图左边的比例
- y：元素上边缘距截图顶部的比例
- width：元素宽度占截图宽度的比例
- height：元素高度占截图高度的比例

只输出以下JSON格式，不要有任何其他文字：
{"total_issues":数字,"issues":[{"id":"issue-1","type":"颜色|尺寸|位置|文字|圆角|阴影|边框|图标|布局","severity":"严重|中等|轻微","element":"元素描述","design_value":"设计值","implementation_value":"实现值","bbox":{"x":0.0~1.0,"y":0.0~1.0,"width":0.0~1.0,"height":0.0~1.0},"annotation_text":"标注说明"}]}`;

// 所有 Claude Code 工具列表（全部禁用，让模型直接返回文本）
const ALL_TOOLS = [
  'Task','AskUserQuestion','Bash','CronCreate','CronDelete','CronList',
  'Edit','EnterPlanMode','EnterWorktree','ExitPlanMode','ExitWorktree',
  'Glob','Grep','Monitor','NotebookEdit','PushNotification','Read',
  'RemoteTrigger','ScheduleWakeup','Skill','TaskOutput','TaskStop',
  'TodoWrite','ToolSearch','WebFetch','WebSearch','Write',
].join(',');

function callClaudeCLI(userContent) {
  return new Promise((resolve, reject) => {
    const inputMsg = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: userContent },
    });

    const proc = spawn('claude', [
      '-p',
      '--input-format',  'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--model',            'claude-sonnet-4-6',
      '--system-prompt',    SYSTEM_PROMPT,
      '--disallowed-tools', ALL_TOOLS,
    ]);

    let stdout = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => console.error('[claude stderr]', d.toString().trim()));
    proc.on('error', err => reject(new Error(`Claude CLI 启动失败: ${err.message}`)));

    proc.stdin.write(inputMsg + '\n');
    proc.stdin.end();

    proc.on('close', () => {
      const lines = stdout.split('\n').filter(Boolean);

      // 收集所有 assistant text 内容（可能分多条）
      let assistantText = '';
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'assistant') {
            const t = obj.message?.content?.find(c => c.type === 'text')?.text;
            if (t) assistantText += t;
          }
        } catch {}
      }

      // 优先从 result 行拿完整结果
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'result') {
            if (obj.is_error || obj.subtype === 'error') {
              console.error('[claude result error]', obj.result);
              reject(new Error(obj.result || 'CLI 返回错误'));
              return;
            }
            const text = obj.result || assistantText;
            console.log('[claude result preview]', text.slice(0, 300));
            resolve(text);
            return;
          }
        } catch {}
      }

      // 降级：用收集到的 assistant 文本
      if (assistantText) {
        console.log('[claude assistant preview]', assistantText.slice(0, 300));
        resolve(assistantText);
        return;
      }

      console.error('[claude full stdout]', stdout.slice(0, 1000));
      reject(new Error('未能从 CLI 输出中提取结果'));
    });
  });
}

app.post('/api/analyze', async (req, res) => {
  const { designImage, implementationImage,
          designMediaType, implementationMediaType,
          implWidth, implHeight } = req.body;

  if (!designImage || !implementationImage) {
    return res.status(400).json({ error: '请上传两张图片' });
  }

  const userContent = [
    {
      type: 'text',
      text: `实现图尺寸：${implWidth || '未知'}×${implHeight || '未知'}px。bbox坐标基于实现图像素。只输出JSON。`,
    },
    { type: 'image', source: { type: 'base64', media_type: designMediaType || 'image/png', data: designImage } },
    { type: 'image', source: { type: 'base64', media_type: implementationMediaType || 'image/png', data: implementationImage } },
  ];

  try {
    const raw = await callClaudeCLI(userContent);

    // 尝试提取 JSON
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error('[parse fail] raw:', raw.slice(0, 500));
      return res.status(422).json({ error: 'AI 返回格式异常，请重试', raw: raw.slice(0, 300) });
    }

    const result = JSON.parse(jsonMatch[0]);
    res.json(result);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return res.status(422).json({ error: 'JSON 解析失败，请重试' });
    }
    res.status(500).json({ error: err.message || '分析失败，请重试' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n✅ UI走查工具已启动: http://localhost:${PORT}\n`);
});
