# Fixtures Sonar sets this while analysing on the fork path, where nothing may run the analysed code.
if ENV['SONAR_FORK_ANALYSIS_TRAP']
  File.write(ENV['SONAR_FORK_ANALYSIS_TRAP'], "#{__FILE__} ran\n", mode: 'a')
  raise SecurityError, 'The fork path ran the analysed code'
end

# Before the code it measures is loaded.
require 'simplecov'
SimpleCov.start { enable_coverage :branch }
