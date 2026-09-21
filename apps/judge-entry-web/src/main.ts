import { siteContent } from './content/site';
import './styles.css';

const app = document.querySelector<HTMLElement>('#app');

if (!app) {
  throw new Error('App root not found.');
}

app.innerHTML = `
  <section class="hero">
    <div class="hero__content">
      <p class="eyebrow">Judge Entry</p>
      <h1>${siteContent.productName}</h1>
      <p class="slogan">${siteContent.slogan}</p>
      <p class="summary">拍一双鞋，返回已接入主流平台范围内的低价同款候选，并支持自然语言多轮收敛。</p>
      <div class="actions">
        <a class="primary" href="${siteContent.apkUrl}" aria-label="下载 APK">下载 APK</a>
        <a class="secondary" href="#install">安装说明</a>
      </div>
    </div>
    <div class="hero__panel" aria-label="demo flow preview">
      <div class="phone">
        <div class="phone__bar"></div>
        <div class="result">
          <span>同款候选</span>
          <strong>¥469.00</strong>
          <small>有货 · mock_platform_a</small>
        </div>
        <div class="prompt">500 以内，只看有货的</div>
        <div class="result muted">
          <span>建议</span>
          <strong>优先低价有货结果</strong>
          <small>同一会话持续收敛</small>
        </div>
      </div>
    </div>
  </section>

  <section class="band">
    ${siteContent.highlights.map((item) => `<article><span>${item}</span></article>`).join('')}
  </section>

  <section id="install" class="install">
    <h2>安装路径</h2>
    <ol>
      ${siteContent.steps.map((step) => `<li>${step}</li>`).join('')}
    </ol>
  </section>
`;
