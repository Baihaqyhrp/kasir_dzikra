# Publikasi Kasir Cloud

## 1. Pasang backend

1. Cadangkan data browser lama. Jangan hapus data situs atau uninstall aplikasi sebelum migrasi selesai.
2. Buka spreadsheet yang akan menjadi database, lalu pilih **Extensions > Apps Script**.
3. Ganti kode Apps Script dengan isi `apps-script.gs`, lalu simpan.
4. Di **Project Settings > Script Properties**, tambahkan `KASIR_INITIAL_USERS` dengan JSON akun karyawan. Untuk akun kasir yang diminta:

```json
[
  {"username":"kasir","nama":"Kasir","password":"ISI_PASSWORD_DI_SCRIPT_PROPERTIES"}
]
```

Ganti nilai password placeholder langsung di Script Properties dengan password pilihan Anda (minimal 9 karakter). Jangan masukkan password ke file source atau commit.

5. Pilih fungsi `setupEmployeeAccounts` di editor Apps Script dan klik **Run**. Setujui izin yang diminta. Fungsi ini menyimpan hash password, membuat kunci autentikasi bila belum ada, lalu menghapus property awal yang berisi password. Fungsi ini aman dijalankan ulang untuk memperbarui password akun `kasir`; jangan gunakan kembali property lama setelah proses selesai.
6. Pilih **Deploy > New deployment > Web app**. Set **Execute as: Me** dan **Who has access: Anyone**, lalu deploy. Endpoint publik hanya mengizinkan operasi data setelah login dan memverifikasi token bertanda tangan. Jangan membagikan Script Properties atau kode akun.

Jika URL deployment berbeda dari URL yang sudah dipakai aplikasi, ubah URL Apps Script di `DEFAULT_SHEET_URL` pada `script.js` dan `www/script.js` sebelum membangun aplikasi. Jika memperbarui deployment lama, gunakan **Manage deployments > Edit > New version** agar URL tetap sama.

## 2. Migrasi dan login

1. Buka aplikasi dari perangkat lama yang masih menyimpan data, pastikan online, lalu login. Migrasi mengirim master lapangan/minuman dan riwayat per tanggal; data browser baru dihapus setelah server mengonfirmasi seluruh migrasi.
2. Ulangi login di setiap perangkat lama yang memiliki data tersendiri. Jangan bersihkan data browser sebelum perangkat tersebut berhasil login sekali.
3. Gunakan akun karyawan berbeda pada tiap orang. Data disimpan bersama di spreadsheet cloud; perangkat mengambil perubahan tanggal aktif setiap 20 detik. Riwayat tanggal lain dimuat saat tanggal dipilih.
4. Uji satu transaksi dari dua perangkat sebelum publikasi penuh. Pastikan nama kasir dan waktu transaksi terlihat, dan data yang dibuat perangkat pertama muncul di perangkat kedua.

Sheet `Kasir Cloud Data` menyimpan snapshot per hari dan katalog. Sheet `Kasir Cloud Operations` mencegah operasi retry tercatat ganda. Penulisan memakai `LockService` dan delta berbasis ID, sehingga transaksi perangkat lain tidak tertimpa.

## Catatan

Sesi login disimpan sementara di `sessionStorage` dan berakhir setelah 8 jam; password tidak disimpan di perangkat. URL Apps Script dan preferensi welcome tetap lokal, tetapi data transaksi/master dihapus dari penyimpanan lokal setelah migrasi berhasil.

Versi aplikasi ini belum memiliki model atau kontrol stok; jadi tidak ada stok yang bisa dimigrasikan atau diperbarui. Data minuman, transaksi, pengeluaran, booking, harga, kasir, dan waktu yang memang tersedia di aplikasi disimpan di cloud.
