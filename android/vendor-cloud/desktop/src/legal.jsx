import React, { useState } from 'react';

// Draft text. Every fact below is taken from this repository; anything the
// operator must decide stays in a bracketed placeholder for review.
const DRAFT_NOTICE = '草稿，上线前请由运营者核对并补充';
const CONTACT = '【请填写联系邮箱】';

const DOCUMENTS = {
  privacy: {
    title: '隐私说明',
    sections: [
      ['我们收集哪些信息', [
        '邮箱地址，用于注册、登录和接收邮箱验证码。',
        '笔记与待办内容，包括待办、灵光一现、今日小记、笔记原文和整理稿。',
        '上传的图片，即你在笔记中添加的照片。',
        '登录会话，用于保持你的登录状态。服务端保存的是会话的校验信息，不保存明文密码。',
      ]],
      ['数据存放在哪里', [
        '云端数据存放在腾讯云 CloudBase 上海区域（ap-shanghai），上传的图片也保存在该环境的文件存储中。',
        '浏览器和桌面端会在本地保存当前账号的缓存与草稿。',
      ]],
      ['登录与验证码', [
        '本站支持微信和邮箱两种登录方式，手机号登录暂不支持。',
        '邮箱登录由腾讯云 CloudBase 身份认证服务处理：验证码、密码校验、图形验证和找回密码都在 CloudBase 完成，本站服务器不接收也不保存你的登录密码。',
        '登录后，浏览器会在本地保存 CloudBase 的登录状态，退出登录时清除。本站只用 CloudBase 返回的登录凭证确认你的身份，然后改用本站自己的会话。',
        '邮件发信服务由运营者在 CloudBase 控制台开启和配置。',
      ]],
      ['笔记如何被整理', [
        '点击「AI 整理」或相关整理功能后，对应的笔记内容会发送给 DeepSeek 模型服务进行整理。桌面端的默认服务地址为 api.deepseek.com；云端整理的具体调用路径请运营者核对后补充。运营者如更换整理服务，需同步更新本说明。',
      ]],
      ['你可以怎样导出和删除数据', [
        '在设置页点击「导出已接收的记录和待上传内容」，即可下载一个 JSON 文件。',
        '在设置页的「注销账号」中输入确认文字后，会立即永久删除这个个人空间里的待办、小记、灵光一现、上传的照片，以及邮箱、微信的登录关联，并清除当前浏览器中的缓存与草稿。删除后无法恢复。',
        '如果空间里还有其他成员，或你同时加入了其他空间，网页暂时无法直接注销，请通过下方联系方式告知运营者处理。',
      ]],
      ['我们不做什么', [
        '我们不出售你的数据。',
      ]],
      ['联系方式', [
        `如对本说明有疑问，请发送邮件至 ${CONTACT}。`,
      ]],
    ],
  },
  terms: {
    title: '用户协议',
    sections: [
      ['服务说明', [
        '网页版和邮箱登录目前处于 Preview 测试阶段。功能和数据结构可能调整，服务也可能因维护、故障或测试安排而暂停。',
      ]],
      ['账号与安全', [
        '请妥善保管你的登录信息，不要把邮箱验证码告诉他人。',
      ]],
      ['可接受的使用', [
        '不得上传违法内容，或侵犯他人隐私和合法权利的内容。',
        '不得干扰服务、绕过图形验证码或邮件发送限制，也不得利用服务大量发送邮件。',
      ]],
      ['数据与备份', [
        '请定期使用导出功能保存重要记录。',
        '未上传的内容会保留在当前浏览器中。清除浏览器数据前，请先确认内容已同步或已导出。',
      ]],
      ['免责', [
        '在法律允许的范围内，对于因服务中断、同步冲突、第三方服务故障或未及时导出而造成的损失，运营者的责任范围以正式版协议为准。【请运营者补充责任限制条款】',
      ]],
      ['协议变更', [
        '协议或服务规则调整后，会在本页面更新。【请补充生效日期】',
      ]],
      ['联系方式', [
        `如有问题，请发送邮件至 ${CONTACT}。`,
      ]],
    ],
  },
};

export default function LegalLinks() {
  const [open, setOpen] = useState('');
  const doc = DOCUMENTS[open];
  return <>
    <div className="legal-links">
      <button type="button" onClick={() => setOpen('privacy')}>隐私说明</button>
      <button type="button" onClick={() => setOpen('terms')}>用户协议</button>
    </div>
    {doc && <div className="modal-backdrop" role="presentation" onClick={() => setOpen('')}>
      <section className="legal-dialog" role="dialog" aria-modal="true" aria-label={doc.title} onClick={event => event.stopPropagation()}>
        <button type="button" className="close" onClick={() => setOpen('')}>关闭</button>
        <h2>{doc.title}</h2>
        <p className="legal-draft">{DRAFT_NOTICE}</p>
        {doc.sections.map(([heading, paragraphs]) => <div key={heading}>
          <h3>{heading}</h3>
          {paragraphs.map(text => <p key={text}>{text}</p>)}
        </div>)}
      </section>
    </div>}
  </>;
}
