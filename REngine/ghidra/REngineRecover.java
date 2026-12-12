// Recover the current function with the selected local REngine profile.
//@category REngine
//@menupath Tools.REngine.Recover current function
import ghidra.app.script.GhidraScript;
import ghidra.app.decompiler.DecompInterface;
import ghidra.program.model.listing.Function;
import java.awt.Font;
import java.nio.file.*;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import javax.swing.*;

public class REngineRecover extends GhidraScript {
    private Function select(String selector) throws Exception {
        if (selector == null) return getFunctionContaining(currentAddress);
        if (selector.startsWith("0x")) return getFunctionContaining(toAddr(selector.substring(2)));
        var matches = getGlobalFunctions(selector);
        if (matches.size() != 1) throw new Exception("Expected exactly one function named " + selector
            + ", got " + matches.size() + ". Try its Ghidra address (0x...).");
        return matches.get(0);
    }

    private String exportOne(Function fn, Path dir) throws Exception {
        if (fn == null || fn.isExternal()) throw new Exception("Select a function with a body.");
        var dec = new DecompInterface();
        try {
            if (!dec.openProgram(currentProgram)) throw new Exception(dec.getLastMessage());
            var result = dec.decompileFunction(fn, 60, monitor);
            if (!result.decompileCompleted() || result.getDecompiledFunction() == null)
                throw new Exception(result.getErrorMessage());
            String code = result.getDecompiledFunction().getC().replace(fn.getName() + "(", "func0(");
            StringBuilder asm = new StringBuilder();
            for (var ins : currentProgram.getListing().getInstructions(fn.getBody(), true)) {
                monitor.checkCancelled();
                asm.append(ins.getAddress()).append(": ").append(ins).append('\n');
                if (asm.length() > 1048576) throw new Exception("Function exceeds 1 MiB.");
            }
            String lang = currentProgram.getLanguageID().toString();
            String arch = lang.startsWith("x86:LE:64") ? "x86_64" :
                lang.startsWith("AARCH64:LE:64") ? "aarch64" : "unknown";
            Files.writeString(dir.resolve("pseudo.c"), code);
            Files.writeString(dir.resolve("asm.txt"), asm.toString());
            Files.writeString(dir.resolve("arch.txt"), arch);
            Files.writeString(dir.resolve("entry.txt"), fn.getEntryPoint().toString());
            return arch;
        } finally {
            dec.dispose();
        }
    }

    private void recover(Path tmp, String arch, Function fn) throws Exception {
        var config = Path.of(System.getProperty("user.home"), "ghidra_scripts", ".rengine-cli-path");
        String exe = Files.readString(config).strip();
        var args = new ArrayList<>(List.of(exe, "recover", "--local-only",
            tmp.resolve("pseudo.c").toString(), "--asm", tmp.resolve("asm.txt").toString()));
        if (!arch.equals("unknown")) args.addAll(List.of("--arch", arch));
        Path out = tmp.resolve("result.txt"), log = tmp.resolve("stderr.txt");
        var builder = new ProcessBuilder(args).redirectOutput(out.toFile()).redirectError(log.toFile());
        builder.environment().remove("RETEST_API_KEY");
        monitor.setMessage("REngine: " + fn.getName());
        Process proc = builder.start();
        try {
            while (!proc.waitFor(200, TimeUnit.MILLISECONDS)) monitor.checkCancelled();
            String stats = Files.readString(log);
            if (proc.exitValue() != 0) throw new Exception(stats);
            String text = Files.readString(out) + "\n\n" + stats;
            println(text);
            if (!isRunningHeadless()) SwingUtilities.invokeLater(() -> {
                var dialog = new JDialog();
                dialog.setTitle("REngine · " + fn.getName());
                var area = new JTextArea(text, 32, 96);
                area.setFont(new Font(Font.MONOSPACED, Font.PLAIN, 14));
                area.setEditable(false);
                area.setCaretPosition(0);
                dialog.setContentPane(new JScrollPane(area));
                dialog.setDefaultCloseOperation(WindowConstants.DISPOSE_ON_CLOSE);
                dialog.pack();
                dialog.setLocationRelativeTo(null);
                dialog.setVisible(true);
            });
        } finally {
            if (proc.isAlive()) proc.destroyForcibly();
        }
    }

    @Override public void run() throws Exception {
        String[] args = getScriptArgs();
        boolean export = isRunningHeadless() && args.length == 3 && args[0].equals("export");
        String selector = export ? args[2] : isRunningHeadless() && args.length == 1 ? args[0] : null;
        Function fn = select(selector);
        Path dir = export ? Path.of(args[1]) : Files.createTempDirectory("rengine-");
        try {
            String arch = exportOne(fn, dir);
            if (export) println("RENGINE_EXPORTED " + fn.getEntryPoint());
            else recover(dir, arch, fn);
        } finally {
            if (!export) {
                for (String file : List.of("pseudo.c","asm.txt","arch.txt","entry.txt","result.txt","stderr.txt"))
                    Files.deleteIfExists(dir.resolve(file));
                Files.deleteIfExists(dir);
            }
        }
    }
}
