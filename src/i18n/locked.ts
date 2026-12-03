type Labels = {
	title: string;
	password: string;
	unlock: string;
	error: string;
};

const translations: Record<string, [string, string, string, string]> = {
	zh_cn: ["加密文章", "阅读口令", "解锁", "解锁失败，请检查口令。"],
	zh_tw: ["加密文章", "閱讀密碼", "解鎖", "解鎖失敗，請確認密碼。"],
	en: [
		"Locked article",
		"Passphrase",
		"Unlock",
		"Could not unlock. Check the passphrase.",
	],
	es: [
		"Artículo protegido",
		"Contraseña",
		"Desbloquear",
		"Comprueba la contraseña.",
	],
	id: ["Artikel terkunci", "Kata sandi", "Buka", "Periksa kata sandi."],
	ja: [
		"限定公開の記事",
		"パスワード",
		"開く",
		"パスワードを確認してください。",
	],
	ko: ["잠긴 글", "비밀번호", "열기", "비밀번호를 확인하세요."],
	th: ["บทความที่ล็อกไว้", "รหัสผ่าน", "ปลดล็อก", "โปรดตรวจสอบรหัสผ่าน"],
	tr: ["Kilitli yazı", "Parola", "Kilidi aç", "Parolayı kontrol edin."],
	vi: [
		"Bài viết đã khóa",
		"Mật khẩu",
		"Mở khóa",
		"Vui lòng kiểm tra mật khẩu.",
	],
};

export function lockedLabels(language: string): Labels {
	const key = language.toLowerCase().replace("-", "_");
	const [title, password, unlock, error] =
		translations[key] ?? translations[key.split("_")[0]] ?? translations.en;
	return { title, password, unlock, error };
}
