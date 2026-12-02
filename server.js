const express = require("express");
const path = require("path");
const OpenAI = require("openai");
const multer = require("multer");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));

// 서버 연결 상태 확인용 API
app.get("/api/health", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, apiKeyConfigured: Boolean(process.env.OPENAI_API_KEY) });
});

const MAX_IMAGES = 20;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_IMAGES, fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp"];
    cb(allowed.includes(file.mimetype) ? null : new Error("JPG, PNG, WEBP 이미지 파일만 올릴 수 있어요. GIF는 정지 이미지로 변환한 뒤 올려 주세요."), allowed.includes(file.mimetype));
  }
});

function toImagePart(file) {
  const dataUrl = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
  return { type: "image_url", image_url: { url: dataUrl, detail: "high" } };
}

app.post("/api/generate", upload.array("images", MAX_IMAGES), async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return res.status(503).json({ error: "운영자가 OPENAI_API_KEY를 설정해야 AI 출제가 작동합니다." });
    }

    const material = (req.body.material || "").trim();
    const imageFiles = req.files || [];
    if (material.length < 10 && imageFiles.length === 0) {
      return res.status(400).json({ error: "공부할 내용을 입력하거나 사진을 한 장 이상 올려 주세요." });
    }

    const n = Math.max(1, Math.min(50, Number(req.body.count) || 10));
    const allowedTypes = ["객관식", "주관식", "OX", "혼합형"];
    const allowedLevels = ["쉬움", "보통", "어려움"];
    const selectedType = allowedTypes.includes(req.body.type) ? req.body.type : "혼합형";
    const selectedLevel = allowedLevels.includes(req.body.difficulty) ? req.body.difficulty : "보통";
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 240000, maxRetries: 1 });
    // Vision-capable model. Set OPENAI_MODEL to override on the hosting service.
    const model = process.env.OPENAI_MODEL || "gpt-4.1";

    // Step 1: read photos in small batches to reduce missed text on multi-page uploads.
    let extractedText = "";
    for (let start = 0; start < imageFiles.length; start += 4) {
      const batch = imageFiles.slice(start, start + 4);
      const readPrompt = `
이 사진들은 한국어 학생 학습자료의 ${start + 1}~${start + batch.length}번째 묶음이야.
문제 출제 전에 사진 속 내용을 최대한 정확하게 문자로 옮겨 적어 줘.
- 제목, 본문, 번호, 글머리표, 표의 행과 열, 수식, 연도, 인명, 용어를 빠뜨리지 말아 줘.
- 표는 행과 열의 관계가 보이도록 텍스트 표기해 줘.
- 흐리거나 가려져 읽을 수 없는 부분은 [판독 어려움]이라고 적고 절대 추측하지 마.
- 사진 순서를 유지하고 각 사진을 [사진 1], [사진 2]처럼 구분해 줘.
- 문제나 선택지가 인쇄되어 있어도 원문을 그대로 옮기고, 답을 임의로 보충하지 마.
- 해석이나 요약 대신 읽히는 원문을 최대한 보존해 줘.
`;
      const content = [{ type: "text", text: readPrompt }, ...batch.map(toImagePart)];
      const read = await client.chat.completions.create({
        model,
        messages: [
          { role: "system", content: "너는 한국어 교과서와 필기 사진을 정확히 읽는 OCR 보조자야. 보이지 않는 글자를 절대 지어내지 마." },
          { role: "user", content }
        ],
        temperature: 0
      });
      extractedText += `\n\n[사진 묶음 ${Math.floor(start / 4) + 1}]\n` + (read.choices[0].message.content || "");
    }

    // Step 2: create questions from both typed text and extracted photo text.
    const instructions = `
너는 한국어 학습 문제 출제 전문가야. 아래의 직접 입력한 글과 사진에서 추출한 글을 근거로 문제를 만들어.
사진 글자 판독 결과에 [판독 어려움]이라고 표시된 부분은 문제의 근거로 사용하지 마.
원자료에 없는 사실을 정답으로 만들지 말고, 보기와 정답이 서로 모순되지 않게 확인해.
문제 수: ${n}
유형: ${selectedType}
난이도: ${selectedLevel}
중요: 정답은 제공된 자료에서 직접 확인할 수 있어야 해. 단순 암기형과 내용 이해형을 적절히 섞고, 같은 사실을 반복해서 묻지 마.
결과는 반드시 JSON 객체 하나로 반환해. 형식:
{"title":"퀴즈 제목","questions":[
 {"type":"객관식|주관식|OX","question":"문제","choices":["선택지1","선택지2","선택지3","선택지4"],"answer":"정답","explanation":"자료에 근거한 짧은 해설"}
]}
객관식은 choices 4개, answer는 choices 중 하나. 주관식은 choices를 빈 배열로. OX 정답은 "O" 또는 "X". 문제 유형은 요청한 유형을 지켜.
[직접 입력한 글]
${material || "(직접 입력 없음)"}

[사진에서 읽은 글]
${extractedText || "(사진 없음)"}
`;
    const response = await client.chat.completions.create({
      model,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "너는 정확하고 친절한 한국어 교육용 문제 출제 도우미야. 제공된 자료에 근거하지 않은 사실은 만들지 마." },
        { role: "user", content: instructions }
      ],
      temperature: 0.2
    });
    const data = JSON.parse(response.choices[0].message.content);
    if (!Array.isArray(data.questions)) throw new Error("문제 형식이 올바르지 않습니다.");
    data.questions = data.questions.slice(0, n).map((q, i) => ({
      id: `${Date.now()}-${i}`,
      type: ["객관식", "주관식", "OX"].includes(q.type) ? q.type : "주관식",
      question: String(q.question || ""),
      choices: Array.isArray(q.choices) ? q.choices.slice(0, 4).map(String) : [],
      answer: String(q.answer || ""),
      explanation: String(q.explanation || "")
    }));
    res.json(data);
  } catch (err) {
    console.error(err);
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "사진 한 장은 10MB 이하로 올려 주세요." : "사진은 최대 20장까지 올릴 수 있어요." });
    }
    const status = Number(err.status) >= 400 && Number(err.status) < 600 ? Number(err.status) : 500;
    let message = err.message || "사진을 읽거나 문제를 만드는 중 오류가 발생했어요.";
    if (err.code === "ETIMEDOUT" || err.name === "APIConnectionTimeoutError") {
      message = "AI가 사진을 읽는 데 시간이 너무 오래 걸렸어요. 사진을 2~4장씩 나누어 다시 시도해 주세요.";
    } else if (err.name === "APIConnectionError") {
      message = "AI 서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.";
    } else if (status === 401) {
      message = "서버의 OpenAI API 키가 올바르지 않아요. 사이트 관리자에게 알려 주세요.";
    } else if (status === 429) {
      message = "AI 사용 한도 또는 결제 한도에 도달했어요. 잠시 후 관리자에게 확인해 주세요.";
    }
    res.status(status).json({ error: message });
  }
});

app.use((err, req, res, next) => {
  if (err) return res.status(400).json({ error: err.message });
  next();
});

const port = process.env.PORT || 3000;
const server = app.listen(port, () => console.log(`AI 문제 출제소 실행 중: http://localhost:${port}`));
// 사진 OCR 요청은 일반 요청보다 오래 걸릴 수 있습니다.
server.requestTimeout = 5 * 60 * 1000;
server.headersTimeout = 6 * 60 * 1000;
server.keepAliveTimeout = 65 * 1000;
